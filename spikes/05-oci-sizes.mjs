// Spike: compressed size of linux/arm64 variants on Docker Hub, and download of their blobs to out/oci/.
import { mkdirSync, existsSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
const download = process.argv.includes('--download')
const repos = [['library/node', '24-alpine'], ['library/postgres', '17-alpine']]
const ACCEPT = 'application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json'
const results = []
for (const [repo, tag] of repos) {
  const { token } = await (await fetch(`https://auth.docker.io/token?service=registry.docker.io&scope=repository:${repo}:pull`)).json()
  const h = { authorization: `Bearer ${token}`, accept: ACCEPT }
  const idxRes = await fetch(`https://registry-1.docker.io/v2/${repo}/manifests/${tag}`, { headers: h })
  const idx = await idxRes.json()
  const m = idx.manifests.find((x) => x.platform?.os === 'linux' && x.platform?.architecture === 'arm64' && (x.platform.variant ?? 'v8') === 'v8')
  const man = await (await fetch(`https://registry-1.docker.io/v2/${repo}/manifests/${m.digest}`, { headers: h })).json()
  const total = man.layers.reduce((a, l) => a + l.size, 0)
  const r = { image: `${repo.replace('library/', '')}:${tag}`, index: idxRes.headers.get('docker-content-digest'), arm64: m.digest, layers: man.layers.length, compressedBytes: total, config: man.config.digest }
  results.push(r)
  if (download) {
    const dir = new URL(`./out/oci/${repo.replace('library/', '')}-${tag}/`, import.meta.url).pathname
    mkdirSync(dir, { recursive: true })
    const blobs = [man.config, ...man.layers]
    for (const [i, b] of blobs.entries()) {
      const file = `${dir}${i === 0 ? 'config.json' : `layer-${String(i).padStart(2, '0')}.tar.gz`}`
      if (existsSync(file)) continue
      const res = await fetch(`https://registry-1.docker.io/v2/${repo}/blobs/${b.digest}`, { headers: h })
      const buf = new Uint8Array(await res.arrayBuffer())
      const d = 'sha256:' + createHash('sha256').update(buf).digest('hex')
      if (d !== b.digest) throw new Error(`digest mismatch ${file}`)
      writeFileSync(file, buf)
    }
    writeFileSync(`${dir}manifest.json`, JSON.stringify(man, null, 2))
  }
}
console.log(JSON.stringify(results, null, 2))
