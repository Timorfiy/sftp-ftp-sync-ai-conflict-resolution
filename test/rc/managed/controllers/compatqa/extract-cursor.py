"""Read the pinned, signed Cursor 3.17.8 distribution without running setup.

Only its exact Inno 6.4.0.1 layout is accepted. See jrsoftware/issrc is-6_4_0,
Shared.Struct, Compression.Base and Setup.FileExtractor for the record format.
No install scripts, setup options, registry or shell operations are executed.
"""
from pathlib import Path
import zlib, struct, mmap, lzma, re, hashlib, json
assert __debug__ and Path.cwd().resolve() == Path(__file__).resolve().parent
handle = Path('downloads/CursorUserSetup-x64-3.17.8.exe').open('rb')
a = mmap.mmap(handle.fileno(), 0, access=mmap.ACCESS_READ)
assert hashlib.sha256(a).hexdigest() == 'a5d34fc5db7a83f4951635184c3b1977c414be99a040956e8ba5c64d03f9624c'
ident=b'rDlPtS\xcd\xe6\xd7\x7b\x0b\x2a'
start=a.find(ident)
table=struct.unpack_from('<8I',a,start+12)
assert table[-1]==zlib.crc32(a[start:start+40])
_,size,_,_,_,offset,files,_=table
assert a[offset:offset+31].startswith(b'Inno Setup Setup Data (6.4.0.1)')
def block(p):
    checksum,length,compressed=struct.unpack_from('<IIB',a,p)
    assert checksum == zlib.crc32(a[p+4:p+9])
    p+=9
    stop=p+length
    blob=bytearray()
    while p<stop:
        part=a[p+4:min(p+4100,stop)]
        assert struct.unpack_from('<I',a,p)[0] == zlib.crc32(part)
        blob.extend(part)
        p+=4+len(part)
    if compressed:
        d=struct.unpack_from('<I',blob,1)[0]
        blob=lzma.decompress(blob[5:],format=lzma.FORMAT_RAW,filters=[{'id':lzma.FILTER_LZMA1,'dict_size':d}])
    return blob,p
hdr,nextp=block(offset+64)
loc,after=block(nextp)

assert len(loc) == 16867 * 87
records = list(struct.iter_unpack('<iiiqqq32s16xHB',loc))
names = {}
off = hdr.find(struct.pack('<II', 0, 56) + '{code:GetDestDir}\\Cursor.exe'.encode('utf-16le'))
assert off > 0
for _ in range(16906):
    fields = []
    for _ in range(10):
        n = struct.unpack_from('<I', hdr, off)[0]
        assert n < 4096 and n % 2 == 0
        fields.append(hdr[off+4:off+4+n].decode('utf-16le'))
        off += 4+n
    app, name = fields[1].split('\\', 1)
    assert app in ('{app}', '{code:GetDestDir}') and ':' not in name
    assert not Path(name).is_absolute() and '..' not in Path(name).parts
    index = struct.unpack_from('<I', hdr, off+20)[0]
    assert index < len(records) and names.setdefault(index, name) == name
    off += 43
assert len(names) == len(set(n.lower() for n in names.values())) == len(records)

def restore(data, offset):
    # Inno's optional BCJ compression filter is local to each 64 KiB file block.
    dest = bytearray(data)
    for match in re.finditer(rb'[\xe8\xe9].{4}', data, re.DOTALL):
        pos = match.start()+1
        if data[pos+3] not in (0, 255):
            continue
        rel = (int.from_bytes(data[pos:pos+3], 'little') - offset - pos - 4) & 0xffffff
        dest[pos:pos+3] = rel.to_bytes(3, 'little')
        if rel & 0x800000:
            dest[pos+3] ^= 0xff
    return dest

out = Path('cursor').resolve()
out.mkdir()
assert a[files:files+9] == b'zlb\x1a\x5d\x00\x00\x80\x00'
handle.seek(files+9)
total = 0
with lzma.LZMAFile(handle,'rb',format=lzma.FORMAT_RAW,filters=[
        {'id':lzma.FILTER_LZMA1, 'dict_size':8388608}]) as stream:
    for index,(first,last,chunk,skip,length,packed,digest,flags,_) in enumerate(records):
        assert first == last == chunk == 0 and skip == total and flags in (128,144,146)
        assert packed == 194734866 and 0 <= length < 220000000
        target = (out / names[index]).resolve()
        assert target.is_relative_to(out)
        target.parent.mkdir(parents=True,exist_ok=True)
        sha = hashlib.sha256()
        with target.open('xb') as f:
            for offset in range(0,length,65536):
                count = min(65536, length-offset)
                data = stream.read(count)
                assert len(data) == count
                if flags & 16: data = restore(data,offset)
                f.write(data)
                sha.update(data)
        assert sha.digest() == digest, f'File {index} checksum differs'
        total += length
assert total == 887865732
Path('proof/cursor-extraction.json').write_text(json.dumps({
    'signedSetupSHA256':hashlib.sha256(a).hexdigest(), 'format':'Inno 6.4.0.1',
    'verifiedFileHashes': len(records), 'unpackedBytes': total,
    'cursorExeSHA256': records[0][6].hex()
}, indent=2)+'\n',encoding='utf-8')
print(f'Extracted and verified {len(records)} files, {total} bytes')
