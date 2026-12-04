// Check that every release asset a test image's README links to downloads, and that its size is
// the one the README gives (to its precision).
//   node tools/check-release-assets.ts OskarLebuda/untainer-images hello node-24-alpine
const [slug, ...paths] = process.argv.slice(2);
if (!slug || !paths.length) {
  console.error('usage: node tools/check-release-assets.ts <owner/repo> <image path>...');
  process.exit(1);
}
let failed = 0;
for (const path of paths) {
  const readme = await (
    await fetch(`https://raw.githubusercontent.com/${slug}/main/${path}/README.md`)
  ).text();
  const rows = [
    ...readme.matchAll(
      /\| \[`([^`]+)`\]\((https:\/\/github\.com\/[^)]+\/releases\/download\/[^)]+)\) \| ([\d.]+) (kB|MB) \|/g,
    ),
  ];
  console.log(`${path}: ${rows.length} assets in README.md`);
  for (const [, name, url, value, unit] of rows) {
    const res = await fetch(url!);
    const bytes = res.ok ? (await res.arrayBuffer()).byteLength : 0;
    const shown = unit === 'MB' ? (bytes / 1e6).toFixed(1) : (bytes / 1e3).toFixed(1);
    const ok = res.ok && shown === value;
    if (!ok) failed++;
    console.log(
      `  ${ok ? 'ok  ' : 'FAIL'} ${name}: HTTP ${res.status}, ${bytes} B (README: ${value} ${unit})`,
    );
  }
}
process.exit(failed ? 1 : 0);
