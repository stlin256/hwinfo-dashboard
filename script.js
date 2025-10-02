document.addEventListener('DOMContentLoaded', () => {
    // DOM 元素获取
    const body = document.body;
    const sidebarToggle = document.getElementById('sidebarToggle');
    const mainContent = document.querySelector('.main-content');
    const fileInput = document.getElementById('csvFileInput');
    const chartsContainer = document.getElementById('chartsContainer');
    const checkboxContainer = document.getElementById('checkboxContainer');
    const statusText = document.getElementById('statusText');
    const loader = document.getElementById('loader');
    const modal = document.getElementById('chartModal');
    const modalCanvas = document.getElementById('modalCanvas');
    const modalChartHeader = document.getElementById('modalChartHeader');
    const maxValueSpan = document.getElementById('maxValue');
    const minValueSpan = document.getElementById('minValue');
    const closeButton = document.querySelector('.close-button');
    const idleIndicator = document.getElementById('idleIndicator');

    // 全局状态
    let fullData = null;
    let chartColors = {};
    let allMetrics = [];
    let visibleMetrics = [];
    let renderedInstances = new Map(); // header -> { card, instance }
    let enlargedChartInstance = null;
    let scrollRequest = null;
    let idleCallbackHandle = null;

    const parserWorker = new Worker('parser.worker.js');

    // 虚拟化参数
    const CHART_HEIGHT = 350;
    const CHART_GAP = 20;
    const ROW_HEIGHT = CHART_HEIGHT + CHART_GAP;
    let columnCount = 3;
    let debounceTimer;

    // --- 事件监听 ---
    sidebarToggle.addEventListener('click', () => {
        body.classList.toggle('sidebar-collapsed');
        body.classList.toggle('sidebar-visible');
        setTimeout(() => smartReflow(false), 300);
    });

    // Enhanced scroll listener for idle loading
    let scrollEndTimer = null;
    mainContent.addEventListener('scroll', () => {
        // 1. Immediately render the visible window on scroll
        renderOnScroll();
        
        // 2. Cancel any pending idle load, as we are actively scrolling
        if (idleCallbackHandle) {
            cancelIdleCallback(idleCallbackHandle);
            idleCallbackHandle = null;
            idleIndicator.classList.remove('visible');
        }

        // 3. Debounce the start of the idle loading for when scrolling stops
        clearTimeout(scrollEndTimer);
        scrollEndTimer = setTimeout(() => {
            startIdleLoading();
        }, 250); // Start idle loading 250ms after the last scroll event
    });
    
    window.addEventListener('resize', () => {
        clearTimeout(debounceTimer);
        debounceTimer = setTimeout(() => {
            if (!fullData) return;
            smartReflow(true); // 强制重绘
        }, 150);
    });
    
    fileInput.addEventListener('change', handleFileSelect);
    parserWorker.onmessage = handleWorkerMessage;
    closeButton.addEventListener('click', closeModal);
    window.addEventListener('click', (event) => { if (event.target == modal) closeModal(); });

    chartsContainer.addEventListener('click', (event) => {
        const card = event.target.closest('.chart-card');
        if (card && card.dataset.header) {
            openModal(card.dataset.header, chartColors[card.dataset.header]);
        }
    });

    // --- 核心功能函数 ---
    function handleFileSelect(event) {
        const file = event.target.files[0];
        if (!file) return;
        loader.classList.add('is-visible');
        statusText.textContent = `正在加载 ${file.name}...`;
        cleanup(); 
        const reader = new FileReader();
        reader.onload = (e) => parserWorker.postMessage(e.target.result);
        reader.readAsText(file, 'UTF-16LE'); // 最终修复：强制使用UTF-16LE编码
    }

    function parseDate(dateStr, timeStr) {
        if (!dateStr || !timeStr) return null;
        const [day, month, year] = dateStr.split('.');
        const [hours, minutes, secondsWithMs] = timeStr.split(':');
        if (!secondsWithMs) return null;
        const [seconds, milliseconds] = secondsWithMs.split('.');
        return new Date(year, month - 1, day, hours, minutes, seconds, milliseconds || 0);
    }

    function handleWorkerMessage(event) {
        loader.classList.remove('is-visible');
        const { success, data, error } = event.data;
        if (success && data.headers.length > 1 && data.data.length > 0) {
            fullData = data;
            fullData.timestamps = fullData.data.map(row => parseDate(row['Date'], row['Time']));
            allMetrics = fullData.headers.filter(h => !['date', 'time'].includes(h.toLowerCase()));
            
            // 最终修复：重写无效图表检测逻辑，使其更强大可靠
            const invalidMetrics = new Set();
            allMetrics.forEach(header => {
                const isYesNo = header.includes('[Yes/No]');
                const hasAtLeastOneValidValue = fullData.data.some(row => {
                    const value = row[header];
                    if (value === null || value === undefined) return false;
                    const valueStr = String(value).trim();
                    if (valueStr === '') return false;
                    
                    if (isYesNo) {
                        const lowerValue = valueStr.toLowerCase();
                        return lowerValue === 'yes' || lowerValue === 'no';
                    } else {
                        return !isNaN(parseFloat(valueStr));
                    }
                });

                if (!hasAtLeastOneValidValue) {
                    invalidMetrics.add(header);
                }
            });

            allMetrics.forEach(h => chartColors[h] = getRandomColor());
            statusText.textContent = `成功加载：${allMetrics.length}项指标，${fullData.data.length}个采样点。`;
            setupControls(invalidMetrics);
            startInitialRender();
        } else {
            alert('解析失败或文件数据无效。');
            statusText.textContent = '文件加载失败。';
            console.error(error || "解析后的数据无效");
        }
    }
    
    function cleanup() {
        for (const { instance } of renderedInstances.values()) {
            if (instance) instance.destroy();
        }
        renderedInstances.clear();
        chartsContainer.innerHTML = '';
        if (idleCallbackHandle) cancelIdleCallback(idleCallbackHandle);
        if (!fullData) checkboxContainer.innerHTML = '<p class="placeholder-text">请先加载文件以显示选项</p>';
    }
    
    function resetAndRender() {
        if (!fullData) return;
        cleanup();
        startInitialRender();
    }

    function startInitialRender() {
        updateLayout();
        renderWindow(0);
        startIdleLoading();
    }

    function setupControls(invalidMetrics = new Set()) {
        checkboxContainer.innerHTML = '';
        const settings = getSettings();
        allMetrics.forEach(header => {
            // 默认不勾选无效图表
            const isChecked = settings[header] !== false && !invalidMetrics.has(header);
            if (invalidMetrics.has(header)) {
                saveSetting(header, false); // 将其状态保存为不勾选
            }

            const controlDiv = document.createElement('div');
            const checkbox = document.createElement('input');
            checkbox.type = 'checkbox';
            checkbox.id = `check-${header}`;
            checkbox.checked = isChecked;
            const label = document.createElement('label');
            label.htmlFor = `check-${header}`;
            label.textContent = header;
            label.title = header;
            controlDiv.appendChild(checkbox);
            controlDiv.appendChild(label);

            checkbox.addEventListener('change', () => {
                saveSetting(header, checkbox.checked);
                smartReflow(false);
            });

            label.addEventListener('click', (e) => {
                e.preventDefault();
                const checkbox = document.getElementById(`check-${header}`);
                if (!checkbox || !checkbox.checked) return;
                const metricIndex = visibleMetrics.indexOf(header);
                if (metricIndex === -1) return;
                const targetRow = Math.floor(metricIndex / columnCount);
                const scrollTop = targetRow * ROW_HEIGHT;
                renderChartAtIndex(metricIndex); // 确保目标已渲染
                mainContent.scrollTo({ top: scrollTop, behavior: 'smooth' });
            });
            checkboxContainer.appendChild(controlDiv);
        });
        updateVisibleMetrics();
    }

    function updateVisibleMetrics() {
        const settings = getSettings();
        visibleMetrics = allMetrics.filter(h => settings[h] !== false);
    }
    
    function updateLayout() {
        if (!fullData) return;
        const containerWidth = chartsContainer.clientWidth;
        columnCount = Math.max(1, Math.floor(containerWidth / (450 + CHART_GAP)));
        const totalRows = Math.ceil(visibleMetrics.length / columnCount);
        chartsContainer.style.height = `${totalRows * ROW_HEIGHT - CHART_GAP}px`;
    }

    function smartReflow(isResize = false) {
        const scrollTop = mainContent.scrollTop;
        const oldVisibleMetrics = [...visibleMetrics];
        updateVisibleMetrics();
        updateLayout();

        // 如果是窗口大小调整或列数变化，则执行最可靠的完全重建
        if (isResize) {
            cleanup();
            mainContent.scrollTop = scrollTop;
            renderWindow(scrollTop);
            startIdleLoading();
            return;
        }

        // 否则，执行智能的、平滑的移动/销毁/创建操作
        const newMetricsSet = new Set(visibleMetrics);

        // 销毁不再可见的图表
        for (const header of oldVisibleMetrics) {
            if (!newMetricsSet.has(header)) {
                const rendered = renderedInstances.get(header);
                if (rendered) {
                    rendered.instance.destroy();
                    rendered.card.remove();
                    renderedInstances.delete(header);
                }
            }
        }

        // 平滑移动仍然可见的图表到新位置
        visibleMetrics.forEach((header, index) => {
            const rendered = renderedInstances.get(header);
            if (rendered) {
                const row = Math.floor(index / columnCount);
                const col = index % columnCount;
                const cardWidth = Math.floor((chartsContainer.clientWidth - (columnCount - 1) * CHART_GAP) / columnCount);
                const top = row * ROW_HEIGHT;
                const left = col * (cardWidth + CHART_GAP);
                rendered.card.style.width = `${cardWidth}px`;
                rendered.card.style.transform = `translate(${left}px, ${top}px)`;
            }
        });

        // 渲染当前视口中新出现的图表
        renderWindow(scrollTop);
        startIdleLoading();
    }

    function renderOnScroll() {
        if (scrollRequest) return;
        scrollRequest = requestAnimationFrame(() => {
            renderWindow(mainContent.scrollTop);
            scrollRequest = null;
        });
    }

    function renderWindow(scrollTop) {
        if (!fullData) return;
        const viewportHeight = mainContent.clientHeight;
        const buffer = ROW_HEIGHT;
        const startIndex = Math.max(0, Math.floor((scrollTop - buffer) / ROW_HEIGHT) * columnCount);
        const endIndex = Math.min(visibleMetrics.length, Math.ceil((scrollTop + viewportHeight + buffer) / ROW_HEIGHT) * columnCount);
        for (let i = startIndex; i < endIndex; i++) {
            renderChartAtIndex(i);
        }
    }
    
    function renderChartAtIndex(index) {
        const header = visibleMetrics[index];
        if (!header || renderedInstances.has(header)) return;

        const row = Math.floor(index / columnCount);
        const col = index % columnCount;
        const cardWidth = Math.floor((chartsContainer.clientWidth - (columnCount - 1) * CHART_GAP) / columnCount);
        const top = row * ROW_HEIGHT;
        const left = col * (cardWidth + CHART_GAP);

        const card = document.createElement('div');
        card.className = 'chart-card';
        card.style.width = `${cardWidth}px`;
        card.style.height = `${CHART_HEIGHT}px`;
        card.style.transform = `translate(${left}px, ${top}px)`;
        card.dataset.header = header;

        const canvasContainer = document.createElement('div');
        canvasContainer.className = 'canvas-container';
        card.appendChild(canvasContainer);
        chartsContainer.appendChild(card);
        
        const instance = createChartInstance(header, canvasContainer);
        renderedInstances.set(header, { card, instance });

        requestAnimationFrame(() => card.classList.add('visible'));
    }

    function createChartInstance(header, container) {
        const canvas = document.createElement('canvas');
        container.appendChild(canvas);
        const isYesNoChart = header.includes('[Yes/No]');
        const chartData = fullData.data.map((row, i) => {
            let value;
            if (isYesNoChart) {
                const rawValue = row[header];
                if (rawValue === 'Yes') value = 1;
                else if (rawValue === 'No') value = 0;
                else value = null;
            } else {
                const parsed = parseFloat(row[header]);
                value = isNaN(parsed) ? null : parsed;
            }
            return { x: fullData.timestamps[i], y: value };
        });
        const yAxisOptions = { title: { display: true, text: '值' } };
        if (isYesNoChart) {
            yAxisOptions.min = -0.1;
            yAxisOptions.max = 1.1;
            yAxisOptions.ticks = {
                stepSize: 1,
                callback: function(value) {
                    if (value === 1) return 'Yes';
                    if (value === 0) return 'No';
                    return null;
                }
            };
        }
        return new Chart(canvas.getContext('2d'), {
            type: 'line',
            data: {
                datasets: [{
                    label: header,
                    data: chartData,
                    borderColor: chartColors[header],
                    borderWidth: 1.5,
                    fill: false,
                    pointRadius: 0,
                    spanGaps: true,
                    stepped: isYesNoChart ? 'before' : false,
                }]
            },
            options: {
                responsive: true, maintainAspectRatio: false, animation: false,
                interaction: { mode: 'index', intersect: false },
                plugins: { title: { display: true, text: header }, legend: { display: false } },
                scales: {
                    x: {
                        type: 'time',
                        time: { unit: 'second', tooltipFormat: 'yyyy-MM-dd HH:mm:ss.SSS', displayFormats: { second: 'HH:mm:ss', minute: 'HH:mm', hour: 'HH:mm' } },
                        ticks: { autoSkip: true, maxRotation: 45, minRotation: 45 }
                    },
                    y: yAxisOptions
                }
            }
        });
    }

    function openModal(header, color) {
        if (!fullData) return;
        modalChartHeader.textContent = header;
        const isYesNoChart = header.includes('[Yes/No]');
        const rawData = fullData.data.map((row, i) => {
            let value;
            if (isYesNoChart) {
                const rawValue = row[header];
                if (rawValue === 'Yes') value = 1;
                else if (rawValue === 'No') value = 0;
                else value = null;
            } else {
                const parsed = parseFloat(row[header]);
                value = isNaN(parsed) ? null : parsed;
            }
            return { x: fullData.timestamps[i], y: value };
        });
        const canvasWidth = modalCanvas.clientWidth || 1000;
        const chartData = downsampleData(rawData, canvasWidth);
        const numericData = chartData.map(d => d.y).filter(v => v !== null);
        maxValueSpan.textContent = numericData.length > 0 ? Math.max(...numericData) : 'N/A';
        minValueSpan.textContent = numericData.length > 0 ? Math.min(...numericData) : 'N/A';
        if (enlargedChartInstance) enlargedChartInstance.destroy();
        enlargedChartInstance = new Chart(modalCanvas.getContext('2d'), {
            type: 'line',
            data: {
                datasets: [{
                    label: header, data: chartData, borderColor: color,
                    borderWidth: 2, fill: false, pointRadius: 1, spanGaps: true,
                }]
            },
            options: {
                responsive: true, maintainAspectRatio: false,
                interaction: { mode: 'index', intersect: false },
                plugins: { legend: { display: true } },
                scales: {
                    x: { type: 'time', time: { tooltipFormat: 'yyyy-MM-dd HH:mm:ss.SSS' }, title: { display: true, text: '时间' } },
                    y: { title: { display: true, text: '值' } }
                }
            }
        });
        modal.classList.add('is-visible');
    }

    function closeModal() {
        modal.classList.remove('is-visible');
        if (enlargedChartInstance) {
            enlargedChartInstance.destroy();
            enlargedChartInstance = null;
        }
    }

    function saveSetting(key, value) {
        let settings = getSettings();
        settings[key] = value;
        localStorage.setItem('hardwareDashboardSettings', JSON.stringify(settings));
    }

    function getSettings() {
        return JSON.parse(localStorage.getItem('hardwareDashboardSettings')) || {};
    }

    function getRandomColor() {
        const hue = Math.floor(Math.random() * 360);
        return `hsl(${hue}, 85%, 55%)`;
    }

    // --- 高级性能优化 ---
    function downsampleData(data, threshold) {
        if (data.length <= threshold) return data;
        const sampledData = [data[0]];
        const bucketSize = (data.length - 2) / (threshold - 2);
        for (let i = 0; i < threshold - 2; i++) {
            const bucketStart = Math.floor(i * bucketSize) + 1;
            const bucketEnd = Math.floor((i + 1) * bucketSize) + 1;
            const bucket = data.slice(bucketStart, bucketEnd);
            if (bucket.length === 0) continue;
            let minPoint = bucket[0], maxPoint = bucket[0];
            for (const point of bucket) {
                if (point.y === null) continue;
                if (minPoint.y === null || point.y < minPoint.y) minPoint = point;
                if (maxPoint.y === null || point.y > maxPoint.y) maxPoint = point;
            }
            if (minPoint.y !== null) {
                if (minPoint.x < maxPoint.x) {
                    sampledData.push(minPoint);
                    if (maxPoint !== minPoint) sampledData.push(maxPoint);
                } else if (minPoint.x > maxPoint.x) {
                    sampledData.push(maxPoint);
                    if (maxPoint !== minPoint) sampledData.push(minPoint);
                } else {
                    sampledData.push(minPoint);
                }
            }
        }
        sampledData.push(data[data.length - 1]);
        return sampledData;
    }

    function startIdleLoading() {
        if (idleCallbackHandle) cancelIdleCallback(idleCallbackHandle);

        // Determine the current viewport boundaries to start loading from
        const scrollTop = mainContent.scrollTop;
        const viewportHeight = mainContent.clientHeight;
        const buffer = ROW_HEIGHT;
        const startIndex = Math.max(0, Math.floor((scrollTop - buffer) / ROW_HEIGHT) * columnCount);
        const endIndex = Math.min(visibleMetrics.length, Math.ceil((scrollTop + viewportHeight + buffer) / ROW_HEIGHT) * columnCount);

        let upIndex = startIndex - 1;
        let downIndex = endIndex;

        function idleLoadTask(deadline) {
            // Show indicator only if there's work to do
            if (upIndex >= 0 || downIndex < visibleMetrics.length) {
                 if (!idleIndicator.classList.contains('visible')) {
                    idleIndicator.classList.add('visible');
                 }
            }

            // Load in alternating directions as long as there's time and work
            while ((deadline.timeRemaining() > 0 || deadline.didTimeout) && (upIndex >= 0 || downIndex < visibleMetrics.length)) {
                
                // Load one chunk downwards
                if (downIndex < visibleMetrics.length) {
                    const header = visibleMetrics[downIndex];
                    if (!renderedInstances.has(header)) {
                        renderChartAtIndex(downIndex);
                    }
                    downIndex++;
                }
                
                // If there's still time, load one chunk upwards
                if ((deadline.timeRemaining() > 0 || deadline.didTimeout) && upIndex >= 0) {
                    const header = visibleMetrics[upIndex];
                    if (!renderedInstances.has(header)) {
                        renderChartAtIndex(upIndex);
                    }
                    upIndex--;
                }
            }

            // Reschedule if there's more work to do
            if (upIndex >= 0 || downIndex < visibleMetrics.length) {
                idleCallbackHandle = requestIdleCallback(idleLoadTask);
            } else {
                idleIndicator.classList.remove('visible');
                idleCallbackHandle = null;
            }
        }
        idleCallbackHandle = requestIdleCallback(idleLoadTask);
    }
});