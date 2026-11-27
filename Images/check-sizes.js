// check-sizes.js
const fs = require('fs');

const lines = fs.readFileSync('ProductImage_rows.csv', 'utf8').split(/\r?\n/).slice(1);
const urls = lines.map(l => (l.match(/https:\/\/[^,]+/) || [])[0]).filter(Boolean);

(async () => {
  const sizes = [];
  for (const url of urls) {
    try {
      const res = await fetch(url, { method: 'HEAD' });
      sizes.push(Number(res.headers.get('content-length') || 0));
    } catch {
      sizes.push(0);
    }
  }
  const total = sizes.reduce((a, b) => a + b, 0);
  const sorted = [...sizes].sort((a, b) => b - a);
  const mb = n => (n / 1024 / 1024).toFixed(2) + ' MB';

  console.log('Images checked:', sizes.length);
  console.log('Total size:', mb(total));
  console.log('Average:', mb(total / sizes.length));
  console.log('Largest:', mb(sorted[0]));
  console.log('Median:', mb(sorted[Math.floor(sorted.length / 2)]));
  console.log('Over 1 MB:', sizes.filter(s => s > 1048576).length);
  console.log('Failed/zero:', sizes.filter(s => !s).length);
})();