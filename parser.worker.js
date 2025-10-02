/**
 * HWiNFO64 CSV Parser Worker
 * This script runs in a background thread to avoid blocking the main UI thread.
 */

function parseCSV(csvText) {
    const lines = csvText.trim().split('\n').filter(line => line.trim() !== '');
    if (lines.length < 2) return { headers: [], data: [] };

    const rawHeaders = lines[0].split(',')
        .map(h => h.trim().replace(/"/g, ''))
        .filter(Boolean);

    // 最终修复：确保所有 header 唯一，从根本上解决问题
    const counts = {};
    const headers = rawHeaders.map(h => {
        counts[h] = (counts[h] || 0) + 1;
        return counts[h] > 1 ? `${h} #${counts[h]}` : h;
    });
        
    const data = lines.slice(1).map(line => {
        const values = line.split(',');
        let row = {};
        headers.forEach((header, i) => {
            row[header] = values[i] ? values[i].trim().replace(/"/g, '') : null;
        });
        return row;
    });
    return { headers, data };
}

self.onmessage = function(event) {
    try {
        const csvText = event.data;
        const parsedData = parseCSV(csvText);
        // Post the parsed data back to the main thread
        self.postMessage({ success: true, data: parsedData });
    } catch (error) {
        // If an error occurs, send an error message back
        self.postMessage({ success: false, error: error.message });
    }
};