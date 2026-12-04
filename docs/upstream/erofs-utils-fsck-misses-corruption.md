# Draft issue: `fsck.erofs --extract` passes three images the kernel cannot read correctly

Status: draft, not sent. Target: erofs-utils (linux-erofs mailing list or the GitHub mirror).

## What happens

`fsck.erofs --extract IMAGE` (no target directory: "check if all files are well encoded") exits 0,
without a message, for each of three images damaged after `mkfs.erofs`:

1. **A superblock checksum that does not match.** The image has `EROFS_FEATURE_COMPAT_SB_CHKSUM`;
   one byte of `checksum` is flipped. The kernel refuses to mount it (`mount: ... Bad message`,
   EBADMSG from `erofs_superblock_csum_verify`). The help text lists `--no-sbcrc` ("bypass the
   superblock checksum verification"), so we expected the check to be on by default.
2. **A chunk index entry past the end of the image.** A chunk-based file (`--chunksize=4096`) gets
   `0x7fffffff` as the block address of its first chunk. The kernel mounts the image, and reading
   the file fails with an I/O error.
3. **A chunk index entry that points at another file's block**, with the superblock checksum
   written again. Both files read without an error, and one has the other's content. We do not
   expect fsck to know the content; but overlapping chunks of two inodes, which mkfs.erofs writes
   only for identical data, might be worth a warning.

We came across this while rewriting chunk indexes of an image ourselves (moving blocks) and
checking the result with `fsck.erofs`; a bug of ours of kinds 1 or 2 would have passed.

## Reproduce

erofs-utils 1.9.1 (Alpine `erofs-utils-1.9.1-r0`, aarch64), Linux 7.3.4 for the mounts.

```sh
mkdir -p tree && head -c 40000 /dev/urandom > tree/a && head -c 40000 /dev/urandom > tree/b
mkfs.erofs -T0 --mkfs-time --chunksize=4096 good.erofs tree
python3 damage.py good.erofs     # writes sum.erofs, past-end.erofs, other.erofs
for f in good sum past-end other; do fsck.erofs --extract $f.erofs; echo "$f: fsck exit $?"; done
# all four: exit 0
mount -t erofs -o ro,loop sum.erofs /mnt          # Bad message
mount -t erofs -o ro,loop past-end.erofs /mnt && cat /mnt/a > /dev/null   # I/O error
```

`damage.py` (the chunk index lies after the inode and its inline xattrs, aligned to its entry
size: 8 bytes with `EROFS_CHUNK_FORMAT_INDEXES`, else 4):

```python
import struct, sys

def crc32c(data, crc=0xFFFFFFFF):
    for b in data:
        crc ^= b
        for _ in range(8):
            crc = (crc >> 1) ^ (0x82F63B78 if crc & 1 else 0)
    return crc

def write_checksum(img):
    img[1028:1032] = b'\0\0\0\0'
    struct.pack_into('<I', img, 1028, crc32c(bytes(img[1024:4096])))

img = bytearray(open(sys.argv[1], 'rb').read())
bs = 1 << img[1024 + 12]
root, = struct.unpack_from('<H', img, 1024 + 14)
meta = struct.unpack_from('<I', img, 1024 + 40)[0] * bs

def inode(nid):
    at = meta + nid * 32
    fmt, xcount = struct.unpack_from('<HH', img, at)
    isize = 64 if fmt & 1 else 32
    size = struct.unpack_from('<Q' if fmt & 1 else '<I', img, at + 8)[0]
    u, = struct.unpack_from('<I', img, at + 16)
    xsize = 12 + (xcount - 1) * 4 if xcount else 0
    return at, isize + xsize, (fmt >> 1) & 7, size, u

# the root directory, inline: name -> nid
at, meta_size, layout, size, _ = inode(root)
data = img[at + meta_size: at + meta_size + size]
count = struct.unpack_from('<H', data, 8)[0] // 12
names = {}
for i in range(count):
    nid, off = struct.unpack_from('<QH', data, i * 12)
    end = struct.unpack_from('<H', data, (i + 1) * 12 + 8)[0] if i + 1 < count else len(data)
    names[bytes(data[off:end]).rstrip(b'\0').decode()] = nid

def index(name):
    at, meta_size, layout, size, u = inode(names[name])
    assert layout == 4, 'chunk-based'
    unit = 8 if u & 0x20 else 4
    first = (at + meta_size + unit - 1) // unit * unit
    return first + (4 if unit == 8 else 0)   # where the first chunk's block address is

bad = bytearray(img); bad[1028] ^= 0xFF
open('sum.erofs', 'wb').write(bad)

bad = bytearray(img); struct.pack_into('<I', bad, index('a'), 0x7FFFFFFF); write_checksum(bad)
open('past-end.erofs', 'wb').write(bad)

bad = bytearray(img)
struct.pack_into('<I', bad, index('a'), struct.unpack_from('<I', img, index('b'))[0]); write_checksum(bad)
open('other.erofs', 'wb').write(bad)
```

## Expected

1. `fsck.erofs` reports the checksum mismatch and exits non-zero, unless `--no-sbcrc` is given.
2. `fsck.erofs --extract` reports a chunk whose block address lies past the end of the device, as
   reading it does.
3. Optional: a warning for chunks of different inodes that overlap.

## Why it matters

Tools that post-process erofs images (moving blocks for locality, deduplicating, appending) use
`fsck.erofs` as the independent check of their output. Today the kernel is the stricter check: a
mount and a full read of the tree. If 1 and 2 are expected behaviour, a line in the man page about
what `--extract` checks would help.
