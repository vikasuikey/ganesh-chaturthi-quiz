const express = require('express');
const path = require('path');

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';
const indexPath = path.join(__dirname, 'index.html');

app.disable('x-powered-by');

app.get('/health', (_req, res) => {
  res.status(200).json({ status: 'ok' });
});

app.get(['/', '/index.html'], (_req, res) => {
  res.sendFile(indexPath);
});

app.get('*', (_req, res) => {
  res.sendFile(indexPath);
});

if (require.main === module) {
  app.listen(PORT, HOST, () => {
    console.log(`Server running at http://${HOST}:${PORT}`);
  });
}

module.exports = app;
