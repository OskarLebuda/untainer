"""Spike helper: the expected file tree of an OCI image, computed from its layer tars.

  python3 15-tar-reference.py synth OUT_DIR      write synthetic layers covering the hard cases
  python3 15-tar-reference.py expect TAR...      print the flattened tree of the layers, as JSON

Python's tarfile reads PAX headers, so xattrs (SCHILY.xattr.*), hard links, devices, FIFOs and
mtimes come straight from the layers. OCI semantics: layers apply in order, `.wh.NAME` deletes
NAME, `.wh..wh..opq` empties its directory of what lower layers put there.
"""
import io
import json
import sys
import tarfile

CAP_NET_RAW = 13
# struct vfs_cap_data, revision 2, effective flag set: cap_net_raw+ep
CAPABILITY = (0x02000001).to_bytes(4, "little") + (1 << CAP_NET_RAW).to_bytes(4, "little") + bytes(12)


def add(tar, name, kind="file", data=b"", mode=0o644, uid=0, gid=0, mtime=1_700_000_000, **extra):
    info = tarfile.TarInfo(name)
    info.mode, info.uid, info.gid, info.mtime = mode, uid, gid, mtime
    info.type = {
        "file": tarfile.REGTYPE, "dir": tarfile.DIRTYPE, "symlink": tarfile.SYMTYPE,
        "hardlink": tarfile.LNKTYPE, "char": tarfile.CHRTYPE, "block": tarfile.BLKTYPE,
        "fifo": tarfile.FIFOTYPE,
    }[kind]
    info.linkname = extra.get("link", "")
    info.devmajor, info.devminor = extra.get("dev", (0, 0))
    info.pax_headers = {f"SCHILY.xattr.{k}": v.decode("latin-1") for k, v in extra.get("xattrs", {}).items()}
    if kind == "file":
        info.size = len(data)
        tar.addfile(info, io.BytesIO(data))
    else:
        tar.addfile(info)


def synth(out):
    with tarfile.open(f"{out}/layer-01.tar", "w", format=tarfile.PAX_FORMAT) as t:
        add(t, "./", "dir", mode=0o750, mtime=1_600_000_000)
        for d in ["bin", "etc", "usr", "usr/bin", "var", "var/cache", "dev", "run", "lib"]:
            add(t, d, "dir", mode=0o755, mtime=1_600_000_100)
        add(t, "bin/ping", data=b"\x7fELF fake ping\n", mode=0o755, xattrs={"security.capability": CAPABILITY})
        add(t, "etc/conf", data=b"one\n", xattrs={"user.note": b"v1"})
        add(t, "etc/old", data=b"to be deleted\n")
        add(t, "etc/secret", data=b"s\n", mode=0o600, uid=1000, gid=1000, mtime=1_650_000_000)
        add(t, "usr/bin/a", data=b"x" * 100_000, mode=0o755)
        add(t, "usr/bin/b", "hardlink", link="usr/bin/a")
        add(t, "usr/bin/c", "hardlink", link="usr/bin/a")
        add(t, "usr/bin/p", data=b"y" * 50_000, mode=0o755)
        add(t, "usr/bin/q", "hardlink", link="usr/bin/p")
        add(t, "lib/link", "symlink", link="../usr/bin/a", mode=0o777)
        add(t, "dev/null", "char", mode=0o666, dev=(1, 3))
        add(t, "dev/sda", "block", mode=0o660, gid=6, dev=(8, 0))
        add(t, "run/pipe", "fifo", mode=0o620)
        add(t, "var/cache/x", data=b"x\n")
        add(t, "var/cache/y", data=b"y\n")
    with tarfile.open(f"{out}/layer-02.tar", "w", format=tarfile.PAX_FORMAT) as t:
        # no entry for "./": the root keeps the mode from layer 1
        add(t, "etc", "dir", mode=0o755, mtime=1_600_000_200)
        add(t, "etc/.wh.old", data=b"")
        add(t, "etc/conf", data=b"two, longer\n", xattrs={"user.note": b"v2"})
        add(t, "var", "dir", mode=0o755, mtime=1_600_000_100)
        add(t, "var/cache", "dir", mode=0o755, mtime=1_600_000_300)
        add(t, "var/cache/.wh..wh..opq", data=b"")
        add(t, "var/cache/z", data=b"z\n")


def expect(paths):
    tree = {}  # path -> entry; hard links share an "inode" key
    inode = 0
    for layer, path in enumerate(paths):
        with tarfile.open(path) as t:
            members = t.getmembers()
            for m in members:  # opaque markers first: they apply to the lower layers only
                name = m.name.lstrip("./").rstrip("/") if m.name not in (".", "./") else ""
                base = name.rsplit("/", 1)[-1]
                if base == ".wh..wh..opq":
                    d = name.rsplit("/", 1)[0] if "/" in name else ""
                    for p in [p for p in tree if p.startswith(d + "/") and tree[p]["layer"] < layer]:
                        del tree[p]
            for m in members:
                name = m.name if m.name in (".", "./") else m.name.lstrip("./").rstrip("/")
                name = "" if name in (".", "./") else name
                base = name.rsplit("/", 1)[-1]
                if base == ".wh..wh..opq":
                    continue
                if base.startswith(".wh."):
                    target = name[: -len(base)] + base[4:]
                    for p in [p for p in tree if p == target or p.startswith(target + "/")]:
                        del tree[p]
                    continue
                if m.islnk():
                    linked = tree[m.linkname.lstrip("./")]
                    tree[name] = linked  # the same object: one inode, several names
                    continue
                inode += 1
                kind = "dir" if m.isdir() else "symlink" if m.issym() else "char" if m.ischr() else \
                    "block" if m.isblk() else "fifo" if m.isfifo() else "file"
                data = t.extractfile(m).read() if m.isfile() else b""
                entry = {
                    "type": kind, "mode": oct(m.mode & 0o7777), "uid": m.uid, "gid": m.gid,
                    "mtime": int(m.mtime), "size": len(data) if kind == "file" else None,
                    "md5": __import__("hashlib").md5(data).hexdigest() if kind == "file" else None,
                    "link": m.linkname if kind == "symlink" else None,
                    "dev": f"{m.devmajor}:{m.devminor}" if kind in ("char", "block") else None,
                    "xattrs": {k[len("SCHILY.xattr."):]: v.encode("latin-1").hex()
                               for k, v in m.pax_headers.items() if k.startswith("SCHILY.xattr.")},
                    "layer": layer, "inode": inode,
                }
                if kind == "dir" and name in tree and tree[name]["type"] == "dir":
                    tree[name].update({k: entry[k] for k in ("mode", "uid", "gid", "mtime", "xattrs")})
                else:
                    tree[name] = entry
    out = {}
    for name, e in sorted(tree.items()):
        out["/" + name if name else "/"] = {k: v for k, v in e.items() if k != "layer"}
    groups = {}
    for name, e in out.items():
        if e["type"] == "file":
            groups.setdefault(e["inode"], []).append(name)
    for e in out.values():
        del e["inode"]
    print(json.dumps({"tree": out, "hardlinkGroups": sorted(sorted(g) for g in groups.values() if len(g) > 1)}))


if __name__ == "__main__":
    {"synth": lambda: synth(sys.argv[2]), "expect": lambda: expect(sys.argv[2:])}[sys.argv[1]]()
