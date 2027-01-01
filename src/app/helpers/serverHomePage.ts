/* eslint-disable no-console */
import fs from 'fs';
import path from 'path';
import os from 'os';
import osUtils from 'os-utils';
import dotenv from 'dotenv';
import config from '../config';
dotenv.config();

// (4)
const logsDir = path.join(process.cwd(), 'logs');
const responseLogFilePath = path.join(logsDir, 'ResponseTime.log');
const errorLogFilePath = path.join(logsDir, 'Error.log');

interface ErrorLogEntry {
  timestamp: string;
  method: string;
  statusCode: string;
  message: string;
  errorPath: string;
  stack: string;
}

interface ResponseLogEntry {
  timestamp: string;
  route: string;
  method: string;
  responseTime: number;
  label: 'Low' | 'Medium' | 'High';
}

// Logged urls and messages come from visitors and are rendered as HTML
const escapeHtml = (value: unknown) =>
  String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

function readLogFile(): {
  errorLogs: ErrorLogEntry[];
  responseTimeLogs: ResponseLogEntry[];
} {
  const errorLogs: ErrorLogEntry[] = [];
  const responseTimeLogs: ResponseLogEntry[] = [];

  try {
    if (fs.existsSync(responseLogFilePath)) {
      const responseLogData = fs.readFileSync(responseLogFilePath, 'utf8');

      // Robustly handle multiple JSON objects on the same line or concatenated
      const normalizedData = responseLogData.replace(/\}[\s]*\{/g, '}\n{');

      normalizedData.split('\n').forEach(entry => {
        if (!entry.trim()) return;

        try {
          const log = JSON.parse(entry);
          if (log.responseTime) {
            const responseTime = parseFloat(log.responseTime);
            const label =
              responseTime > 2000
                ? 'High'
                : responseTime > 1000
                  ? 'Medium'
                  : 'Low';

            responseTimeLogs.push({
              timestamp: new Date(log.timestamp).toLocaleString(),
              route: escapeHtml(log.url || 'N/A'),
              method: escapeHtml(log.method || 'N/A'),
              responseTime,
              label,
            });
          }
        } catch (err) {
          console.error('Error parsing response time log entry:', err);
        }
      });
    }
  } catch (err) {
    console.error('Error reading response time log file:', err);
  }

  try {
    if (fs.existsSync(errorLogFilePath)) {
      const errorLogData = fs.readFileSync(errorLogFilePath, 'utf8');

      // Robustly handle multiple JSON objects on the same line or concatenated
      const normalizedErrorData = errorLogData.replace(/\}[\s]*\{/g, '}\n{');

      normalizedErrorData.split('\n').forEach(entry => {
        if (!entry.trim()) return;
        try {
          const log = JSON.parse(entry);
          if (
            log.level === 'error' &&
            !(log.url && log.url.includes('/favicon.ico'))
          ) {
            errorLogs.push({
              timestamp: new Date(log.timestamp).toLocaleString(),
              method: escapeHtml(log.method || 'N/A'),
              statusCode: escapeHtml(log.status || 'N/A'),
              message: escapeHtml(log.message),
              errorPath: escapeHtml(log.url || 'N/A'),
              stack: escapeHtml(log.stack || 'No stack trace available'),
            });
          }
        } catch (err) {
          console.error('Error parsing error log entry:', err);
        }
      });
    }
  } catch (err) {
    console.error('Error reading error log file:', err);
  }

  return {
    errorLogs: errorLogs.reverse(),
    responseTimeLogs: responseTimeLogs.reverse(),
  };
}

async function generateCpuUsageHtml(): Promise<string> {
  return new Promise(resolve => {
    osUtils.cpuUsage((usage: number) => {
      const totalCores = os.cpus().length;
      const cpuUsagePercentage = usage * 100;
      const usedCores = Math.ceil((cpuUsagePercentage / 100) * totalCores);
      const idleCores = totalCores - usedCores;

      resolve(`
        <div id="cpu-usage">
          <div class="cpu-stats">
            <div class="mem-item">Total Cores: <span>${totalCores}</span></div>
            <div class="mem-item">CPU Usage: <span>${cpuUsagePercentage.toFixed(2)}%</span></div>
            <div class="cpu-usage-bar"><div class="cpu-usage-fill" style="width: ${cpuUsagePercentage.toFixed(2)}%"></div></div>
            <div class="mem-grid">
               <div class="mem-item">Used: <span>${usedCores}</span></div>
               <div class="mem-item">Idle: <span>${idleCores}</span></div>
            </div>
          </div>
        </div>
      `);
    });
  });
}

function generateErrorLogTable(errorLogs: ErrorLogEntry[]): string {
  if (errorLogs.length === 0) {
    return '<p style="text-align: center; padding: 2rem;">No error logs available.</p>';
  }

  let tableHtml = `
    <table>
      <thead>
        <tr>
          <th>Time</th>
          <th>Method</th>
          <th>Status</th>
          <th>Message</th>
          <th>Path</th>
        </tr>
      </thead>
      <tbody>
  `;

  errorLogs.forEach(log => {
    tableHtml += `
      <tr>
        <td>${log.timestamp}</td>
        <td>${log.method}</td>
        <td>${log.statusCode}</td>
        <td>${log.message}</td>
        <td>${log.errorPath}</td>
      </tr>
    `;
  });

  tableHtml += '</tbody></table>';
  return tableHtml;
}

function generateResponseTimeTable(
  responseTimeLogs: ResponseLogEntry[],
): string {
  if (responseTimeLogs.length === 0) {
    return '<p style="text-align: center; padding: 2rem;">No response time logs available.</p>';
  }

  let tableHtml = `
    <table>
      <thead>
        <tr>
          <th>Time</th>
          <th>Route</th>
          <th>Method</th>
          <th>Latency</th>
          <th>Status</th>
        </tr>
      </thead>
      <tbody>
  `;

  responseTimeLogs.forEach(log => {
    const labelClass = `bg-${log.label.toLowerCase()}`;
    tableHtml += `
      <tr>
        <td>${log.timestamp}</td>
        <td>${log.route}</td>
        <td>${log.method}</td>
        <td>${log.responseTime.toFixed(2)}ms</td>
        <td><span class="badge ${labelClass}">${log.label}</span></td>
      </tr>
    `;
  });

  tableHtml += '</tbody></table>';
  return tableHtml;
}

async function serverHomePage(): Promise<string> {
  const {
    totalRequests,
    totalErrors,
    avgResponseTime,
    errorRate,
    memory,
    errorLogs,
    responseTimeLogs,
  } = getMonitorStats();

  const errorLogTableHtml = generateErrorLogTable(errorLogs);
  const responseTimeTableHtml = generateResponseTimeTable(responseTimeLogs);
  // const errorLogTableHtml = '...';
  // const responseTimeTableHtml = '...';
  const cpuUsageHtml = await generateCpuUsageHtml();

  const monitorClientConfig = Buffer.from(
    JSON.stringify({
      chartLabels: responseTimeLogs
        .slice(0, 20)
        .reverse()
        .map(l => l.timestamp.split(', ')[1]),
      chartData: responseTimeLogs
        .slice(0, 20)
        .reverse()
        .map(l => l.responseTime),
    }),
  ).toString('base64');

  return `
  <!DOCTYPE html>
  <html lang="en">
    <head>
      <meta charset="UTF-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1.0" />
      <title>${config.preffered_website_name || 'Server'} Monitor v2.5.2</title>
      <script src="https://cdn.jsdelivr.net/npm/chart.js"></script>
      <link rel="stylesheet" href="https://cdnjs.cloudflare.com/ajax/libs/font-awesome/6.4.0/css/all.min.css">
      <style>
        @import url('https://fonts.googleapis.com/css2?family=Inter:wght@300;400;500;600;700&display=swap');

        :root {
          --bg-dark: #0f172a;
          --card-bg: rgba(30, 41, 59, 0.7);
          --accent-blue: #3b82f6;
          --accent-green: #10b981;
          --accent-red: #ef4444;
          --accent-yellow: #f59e0b;
          --accent-purple: #8b5cf6;
          --text-primary: #f8fafc;
          --text-secondary: #94a3b8;
          --border-color: rgba(255, 255, 255, 0.1);
        }

        * { margin: 0; padding: 0; box-sizing: border-box; }

        body {
          font-family: 'Inter', sans-serif;
          background-color: var(--bg-dark);
          color: var(--text-primary);
          background-image:
            radial-gradient(at 0% 0%, rgba(59, 130, 246, 0.15) 0px, transparent 50%),
            radial-gradient(at 100% 0%, rgba(139, 92, 246, 0.1) 0px, transparent 50%);
          background-attachment: fixed;
          min-height: 100vh;
          overflow-x: hidden;
        }

        .container { max-width: 1400px; margin: 0 auto; padding: 1.5rem; display: none; }

        /* Stats Bar */
        .stats-grid {
          display: grid;
          grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
          gap: 1rem;
          margin-bottom: 1.5rem;
        }

        .stat-card {
          background: var(--card-bg);
          padding: 1.25rem;
          border-radius: 1rem;
          border: 1px solid var(--border-color);
          backdrop-filter: blur(10px);
          transition: all 0.3s cubic-bezier(0.4, 0, 0.2, 1);
        }
        .stat-card:hover { transform: translateY(-5px); border-color: var(--accent-blue); }

        .stat-header { display: flex; justify-content: space-between; align-items: center; margin-bottom: 0.5rem; }
        .stat-icon { font-size: 1.25rem; opacity: 0.8; }
        .stat-label { color: var(--text-secondary); font-size: 0.8rem; font-weight: 500; text-transform: uppercase; }
        .stat-value { font-size: 1.75rem; font-weight: 700; color: var(--text-primary); }

        /* Main Dashboard Area */
        .dashboard-grid {
          display: grid;
          grid-template-columns: 2fr 1fr;
          gap: 1.5rem;
          margin-bottom: 1.5rem;
        }

        .card {
          background: var(--card-bg);
          border-radius: 1.25rem;
          border: 1px solid var(--border-color);
          padding: 1.5rem;
          backdrop-filter: blur(10px);
        }

        .card-title { display: flex; align-items: center; gap: 0.75rem; margin-bottom: 1.5rem; color: var(--text-secondary); font-size: 0.9rem; font-weight: 600; text-transform: uppercase; }

        /* Custom UI Components */
        .tabs-nav {
          display: flex;
          gap: 0.5rem;
          background: rgba(15, 23, 42, 0.4);
          padding: 0.4rem;
          border-radius: 0.75rem;
          margin-bottom: 1rem;
        }

        .tab-btn {
          padding: 0.6rem 1.2rem;
          border: none;
          background: transparent;
          color: var(--text-secondary);
          border-radius: 0.5rem;
          cursor: pointer;
          font-weight: 500;
          transition: all 0.2s;
          display: flex; align-items: center; gap: 0.5rem;
        }
        .tab-btn.active { background: var(--accent-blue); color: white; box-shadow: 0 4px 6px -1px rgba(59, 130, 246, 0.5); }

        .table-container { max-height: 500px; overflow-y: auto; scrollbar-width: thin; }
        table { width: 100%; border-collapse: collapse; }
        th { text-align: left; padding: 0.75rem 1rem; color: var(--text-secondary); font-size: 0.75rem; text-transform: uppercase; border-bottom: 1px solid var(--border-color); }
        td { padding: 0.75rem 1rem; border-bottom: 1px solid var(--border-color); font-size: 0.85rem; color: var(--text-primary); }
        tr:hover td { background: rgba(255, 255, 255, 0.02); }

        .badge { padding: 0.2rem 0.6rem; border-radius: 0.375rem; font-size: 0.7rem; font-weight: 600; text-transform: uppercase; }
        .bg-low { background: rgba(16, 185, 129, 0.1); color: var(--accent-green); }
        .bg-medium { background: rgba(245, 158, 11, 0.1); color: var(--accent-yellow); }
        .bg-high { background: rgba(239, 68, 68, 0.1); color: var(--accent-red); }

        /* Header */
        header { display: flex; justify-content: space-between; align-items: center; margin-bottom: 2rem; }
        .logo { font-size: 1.25rem; font-weight: 800; letter-spacing: -0.025em; color: var(--text-primary); }
        .logo span { color: var(--accent-blue); }
        .header-actions { display: flex; gap: 0.75rem; align-items: center; }

        .pulse { width: 8px; height: 8px; background: var(--accent-green); border-radius: 50%; box-shadow: 0 0 0 0 rgba(16, 185, 129, 0.7); animation: pulse-anim 2s infinite; }
        @keyframes pulse-anim { 0% { box-shadow: 0 0 0 0 rgba(16, 185, 129, 0.7); } 70% { box-shadow: 0 0 0 10px rgba(16, 185, 129, 0); } 100% { box-shadow: 0 0 0 0 rgba(16, 185, 129, 0); } }

        .btn-circle { width: 40px; height: 40px; border-radius: 50%; border: 1px solid var(--border-color); background: var(--card-bg); color: white; cursor: pointer; transition: all 0.2s; display: flex; align-items: center; justify-content: center; }
        .btn-circle:hover { background: var(--accent-blue); border-color: var(--accent-blue); }

        .search-box { position: relative; width: 300px; }
        .search-box input { width: 100%; padding: 0.5rem 1rem 0.5rem 2.5rem; border-radius: 0.5rem; border: 1px solid var(--border-color); background: rgba(0,0,0,0.2); color: white; outline: none; }
        .search-box i { position: absolute; left: 0.8rem; top: 50%; transform: translateY(-50%); color: var(--text-secondary); }

        #cpu-usage h2 { display: none; }
        .cpu-stats { display: flex; flex-direction: column; gap: 1rem; }
        .cpu-usage-bar { height: 12px; background: rgba(255,255,255,0.05); border-radius: 6px; overflow: hidden; position: relative; }
        .cpu-usage-fill { height: 100%; background: linear-gradient(to right, var(--accent-blue), var(--accent-purple)); border-radius: 6px; transition: width 0.5s ease; }

        .mem-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 0.5rem; font-size: 0.8rem; color: var(--text-secondary); margin-top: 0.5rem; }
        .mem-item { display: flex; justify-content: space-between; }
        .mem-item span { font-weight: 600; color: var(--text-primary); }

        @media (max-width: 1024px) { .dashboard-grid { grid-template-columns: 1fr; } }
      </style>
    </head>
    <body>
      <!-- Hidden config data -->
      <script id="MONITOR_CONFIG" type="text/plain">${monitorClientConfig}</script>

      <div id="main-view" class="container">
        <header>
          <div class="logo">${(config.preffered_website_name || 'Server').toUpperCase()}<span> MONITOR</span></div>
          <div class="header-actions">
            <div style="display: flex; align-items: center; gap: 0.5rem; background: rgba(0,0,0,0.2); padding: 0.5rem 1rem; border-radius: 2rem;">
              <div class="pulse"></div>
              <span id="update-timer" style="font-size: 0.7rem; font-weight: 600; color: var(--accent-green);">SYSTEM ACTIVE</span>
            </div>
            <button class="btn-circle" title="Refresh" onclick="updateAllData()"><i class="fas fa-sync-alt"></i></button>
            <button class="btn-circle" title="Print" onclick="window.print()"><i class="fas fa-print"></i></button>
          </div>
        </header>

        <div class="stats-grid">
          <div class="stat-card">
            <div class="stat-header"><span class="stat-label">Total Requests</span><i class="fas fa-exchange-alt stat-icon" style="color: var(--accent-blue);"></i></div>
            <div class="stat-value" id="stat-requests">${totalRequests}</div>
          </div>
          <div class="stat-card">
            <div class="stat-header"><span class="stat-label">Avg Latency</span><i class="fas fa-bolt stat-icon" style="color: var(--accent-yellow);"></i></div>
            <div class="stat-value" id="stat-latency">${avgResponseTime}ms</div>
          </div>
          <div class="stat-card">
            <div class="stat-header"><span class="stat-label">Total Errors</span><i class="fas fa-bug stat-icon" style="color: var(--accent-red);"></i></div>
            <div class="stat-value" id="stat-errors">${totalErrors}</div>
          </div>
          <div class="stat-card">
            <div class="stat-header"><span class="stat-label">Error Rate</span><i class="fas fa-percent stat-icon" style="color: var(--accent-purple);"></i></div>
            <div class="stat-value" id="stat-error-rate">${errorRate}%</div>
          </div>
          <div class="stat-card">
            <div class="stat-header"><span class="stat-label">Memory Usage</span><i class="fas fa-memory stat-icon" style="color: var(--accent-green);"></i></div>
            <div class="stat-value" id="stat-memory">${memory.usagePercentage}%</div>
            <div class="mem-grid">
              <div class="mem-item">Used: <span id="mem-used">${memory.used}GB</span></div>
              <div class="mem-item">Total: <span id="mem-total">${memory.total}GB</span></div>
            </div>
          </div>
        </div>

        <div class="dashboard-grid">
          <div class="card">
            <div class="card-title"><i class="fas fa-chart-area"></i> Latency Trend (Last 20 requests)</div>
            <canvas id="latencyChart" height="120"></canvas>
          </div>
          <div class="card">
            <div class="card-title"><i class="fas fa-microchip"></i> System Resources</div>
            <div id="cpu-info">${cpuUsageHtml}</div>
            <div class="cpu-stats" style="margin-top: 1.5rem;">
               <div class="stat-label" style="font-size: 0.7rem;">Heap Usage (RAM)</div>
               <div class="cpu-usage-bar"><div id="mem-bar" class="cpu-usage-fill" style="width: ${memory.usagePercentage}%"></div></div>
            </div>
          </div>
        </div>

        <div class="card">
          <div class="card-header" style="margin-bottom: 1rem; border-bottom: 1px solid var(--border-color); padding-bottom: 1rem;">
            <div class="tabs-nav" style="margin-bottom: 0;">
              <button class="tab-btn active" onclick="switchTab(event, 'tab-activity')"><i class="fas fa-stream"></i> Activity Log</button>
              <button class="tab-btn" onclick="switchTab(event, 'tab-errors')"><i class="fas fa-skull-crossbones"></i> Error Incidents</button>
            </div>
            <div class="search-box">
              <i class="fas fa-search"></i>
              <input type="text" id="log-search" placeholder="Search routes, methods or errors..." onkeyup="filterLogs()">
            </div>
            <button class="btn-circle" onclick="exportToCSV()" title="Export CSV"><i class="fas fa-file-csv"></i></button>
          </div>

          <div id="tab-activity" class="tab-content table-container">
            ${responseTimeTableHtml}
          </div>
          <div id="tab-errors" class="tab-content table-container" style="display: none;">
            ${errorLogTableHtml}
          </div>
        </div>
      </div>

      <script>
        let CLIENT_CONFIG = {};

        try {
          const rawData = document.getElementById('MONITOR_CONFIG').textContent;
          CLIENT_CONFIG = JSON.parse(atob(rawData));
        } catch (e) {
          console.error("Critical: Failed to load monitor configuration.", e);
        }

        let latencyChart;
        const POLL_INTERVAL = 5000;

        function startDashboard() {
          document.getElementById('main-view').style.display = 'block';
          initChart();
          setInterval(updateAllData, POLL_INTERVAL);
        }

        function switchTab(e, id) {
          document.querySelectorAll('.tab-content').forEach(t => t.style.display = 'none');
          document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
          document.getElementById(id).style.display = 'block';
          e.currentTarget.classList.add('active');
        }

        function initChart() {
          const ctx = document.getElementById('latencyChart').getContext('2d');
          latencyChart = new Chart(ctx, {
            type: 'line',
            data: {
              labels: CLIENT_CONFIG.chartLabels,
              datasets: [{
                label: 'Latency (ms)',
                data: CLIENT_CONFIG.chartData,
                borderColor: '#3b82f6',
                backgroundColor: 'rgba(59, 130, 246, 0.1)',
                fill: true,
                tension: 0.4,
                borderWidth: 3,
                pointRadius: 5,
                pointHoverRadius: 8,
                pointBackgroundColor: '#3b82f6',
                pointBorderColor: '#fff'
              }]
            },
            options: {
              responsive: true,
              plugins: { legend: { display: false } },
              scales: {
                y: { grid: { color: 'rgba(255,255,255,0.05)' }, ticks: { color: '#94a3b8' } },
                x: { grid: { display: false }, ticks: { color: '#94a3b8' } }
              }
            }
          });
        }

        async function updateAllData() {
          try {
            const res = await fetch('/monitor/data');
            const data = await res.json();

            // Update Stats
            document.getElementById('stat-requests').innerText = data.totalRequests;
            document.getElementById('stat-latency').innerText = data.avgResponseTime + 'ms';
            document.getElementById('stat-errors').innerText = data.totalErrors;
            document.getElementById('stat-error-rate').innerText = data.errorRate + '%';
            document.getElementById('stat-memory').innerText = data.memory.usagePercentage + '%';
            document.getElementById('mem-used').innerText = data.memory.used + 'GB';
            document.getElementById('mem-bar').style.width = data.memory.usagePercentage + '%';

            // Update Chart
            latencyChart.data.labels = data.chartLabels;
            latencyChart.data.datasets[0].data = data.chartData;
            latencyChart.update('none');

            // Refresh Activity Log
            const activityHtml = generateResponseTable(data.responseTimeLogs);
            document.getElementById('tab-activity').innerHTML = activityHtml;

            // Refresh Error Log
            const errorHtml = generateErrorTable(data.errorLogs);
            document.getElementById('tab-errors').innerHTML = errorHtml;

          } catch (e) { console.error('Update failed', e); }
        }

        function generateResponseTable(logs) {
          if (!logs.length) return '<p style="padding:2rem;text-align:center">No activity</p>';
          return '<table><thead><tr><th>Time</th><th>Route</th><th>Method</th><th>Latency</th><th>Status</th></tr></thead><tbody>' +
            logs.map(l => '<tr><td>' + l.timestamp + '</td><td>' + l.route + '</td><td>' + l.method + '</td><td>' + l.responseTime.toFixed(2) + 'ms</td><td><span class="badge bg-' + l.label.toLowerCase() + '">' + l.label + '</span></td></tr>').join('') + '</tbody></table>';
        }

        function generateErrorTable(logs) {
          if (!logs.length) return '<p style="padding:2rem;text-align:center">No errors</p>';
          return '<table><thead><tr><th>Time</th><th>Method</th><th>Status</th><th>Message</th><th>Path</th></tr></thead><tbody>' +
            logs.map(l => '<tr><td>' + l.timestamp + '</td><td>' + l.method + '</td><td>' + l.statusCode + '</td><td>' + l.message + '</td><td>' + l.errorPath + '</td></tr>').join('') + '</tbody></table>';
        }

        function filterLogs() {
          const q = document.getElementById('log-search').value.toLowerCase();
          document.querySelectorAll('tbody tr').forEach(tr => {
            tr.style.display = tr.innerText.toLowerCase().includes(q) ? '' : 'none';
          });
        }

        function exportToCSV() {
          const rows = [['Timestamp', 'Route', 'Method', 'Latency', 'Label']];
          document.querySelectorAll('#tab-activity tr').forEach(tr => {
            const cols = Array.from(tr.querySelectorAll('td')).map(td => td.innerText);
            if (cols.length) rows.push(cols);
          });
          const csvContent = "data:text/csv;charset=utf-8," + rows.map(e => e.join(",")).join("\\n");
          const encodedUri = encodeURI(csvContent);
          const link = document.createElement("a");
          link.setAttribute("href", encodedUri);
          link.setAttribute("download", "server_logs.csv");
          document.body.appendChild(link);
          link.click();
        }

        window.onload = () => {
          startDashboard();
        };
      </script>
    </body>
  </html>
`;
}

export default serverHomePage;

export function getMonitorStats() {
  const { errorLogs, responseTimeLogs } = readLogFile();

  const totalRequests = responseTimeLogs.length;
  const totalErrors = errorLogs.length;
  const avgResponseTime =
    totalRequests > 0
      ? (
          responseTimeLogs.reduce((acc, log) => acc + log.responseTime, 0) /
          totalRequests
        ).toFixed(2)
      : '0';
  const errorRate =
    totalRequests > 0
      ? ((totalErrors / (totalRequests + totalErrors)) * 100).toFixed(2)
      : '0';

  const memory = {
    total: (os.totalmem() / 1024 / 1024 / 1024).toFixed(2),
    free: (os.freemem() / 1024 / 1024 / 1024).toFixed(2),
    used: ((os.totalmem() - os.freemem()) / 1024 / 1024 / 1024).toFixed(2),
    usagePercentage: (
      ((os.totalmem() - os.freemem()) / os.totalmem()) *
      100
    ).toFixed(2),
  };

  return {
    totalRequests,
    totalErrors,
    avgResponseTime,
    errorRate,
    memory,
    chartLabels: responseTimeLogs
      .slice(0, 20)
      .reverse()
      .map(l => l.timestamp.split(', ')[1]),
    chartData: responseTimeLogs
      .slice(0, 20)
      .reverse()
      .map(l => l.responseTime),
    errorLogs: errorLogs.slice(0, 50000), // Limit for real-time
    responseTimeLogs: responseTimeLogs.slice(0, 50000), // Limit for real-time
  };
}
