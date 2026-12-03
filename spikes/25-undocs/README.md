# Spike: a custom landing inside undocs

`proto/` is a minimal undocs site (the version Nitro's docs pin) with its own landing as
`.docs/pages/index.vue` and `landing: false`, so undocs' landing glow stays off.

    cd spikes/25-undocs/proto && npm install && NITRO_PRESET=static npx undocs build
    node spikes/25-undocs/shot.mjs spikes/25-undocs/proto/.output/public <out-prefix>   # 390 and 1440 px
    node spikes/25-undocs/weight.mjs spikes/25-undocs/proto/.output/public              # bytes on /

`NITRO_APP_BASE_URL=/docs/` makes the prerender fail: undocs serves from `/` only.
