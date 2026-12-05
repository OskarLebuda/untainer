# Draft: a network policy for a kernel in a worker

**Kind:** feature request. Draft, not filed.

## What

`createKernel({ worker: true, net })` takes only a network spec
(`{ kind: 'net', backend: { kind: 'direct' } }`); a `NetBackend` object, `policyBackend()`'s
among them, is refused (`BootError: net is a NetDevice or NetBackend object, which cannot cross
to the worker`). So a kernel in a worker can have the whole network the host process reaches, or
none, but not a policy such as "the internet, without the host's loopback, its own addresses and
the private and link-local ranges".

## Why it matters

The worker is what keeps a guest that loops from holding the host's event loop; a guest given a
network is the one most worth keeping away from the host's own services and its LAN (cloud
metadata at 169.254.169.254, a database bound to the LAN address). Today the two exclude each
other: the policy has to run on the host's thread.

## What would do

Either of:

1. A declarative policy in the spec, applied in the worker by `policyBackend()`:
   `{ kind: 'net', backend: { kind: 'direct' }, deny?: string[] /* CIDRs */, denyHost?: boolean
   /* the host's own addresses */ }`, checked on the address each connection and UDP flow goes
   to.
2. A policy callback that stays on the owner's thread: the worker asks the owner over a message
   port for each new connection (`{ transport, host, port }` → allow or refuse), as `policyBackend`
   asks its `policy` today. A connection waits for the answer; data does not cross.

(1) is simpler and needs no round trip; (2) keeps any policy possible.

## Reproduction

```js
import { createKernel, directBackend, policyBackend } from 'unkernel/node';

await createKernel({ worker: true, net: policyBackend(directBackend(), () => true) });
// BootError: createKernel({ worker: true }): net is a NetDevice or NetBackend object, which
// cannot cross to the worker; ...
```

unkernel 0.3.0-261202-b033dc7, Node 24.
