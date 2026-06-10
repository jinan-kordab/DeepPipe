// DeepPipe — Document Ingestion & AI Search Pipeline - Copyright © Jinan Kordab 2026
import assert from 'node:assert';
import zlib from 'node:zlib';
import { createHash } from 'node:crypto';
import '../quiet-dotenv.mjs';
import { openPipeline } from '@kordabjinan/deeppipe';

/** Assembles a minimal but valid PDF from object bodies. */
function buildPdf(objects, rootNum = 1, trailerExtra = '') {
  const parts = [Buffer.from('%PDF-1.5\n%\xe2\xe3\xcf\xd3\n', 'latin1')];
  for (let i = 0; i < objects.length; i++) {
    parts.push(Buffer.from(`${i + 1} 0 obj\n`, 'latin1'));
    parts.push(Buffer.isBuffer(objects[i]) ? objects[i] : Buffer.from(objects[i], 'latin1'));
    parts.push(Buffer.from('\nendobj\n', 'latin1'));
  }
  parts.push(
    Buffer.from(
      `trailer\n<< /Root ${rootNum} 0 R ${trailerExtra} /Size ${objects.length + 1} >>\n%%EOF`,
      'latin1',
    ),
  );
  return Buffer.concat(parts);
}

/** Wraps content-stream bytes in a stream object (optionally FlateDecode). */
function streamObject(content, flate) {
  const bytes = flate ? zlib.deflateSync(Buffer.from(content, 'latin1')) : Buffer.from(content, 'latin1');
  const filter = flate ? ' /Filter /FlateDecode' : '';
  const head = Buffer.from(`<< /Length ${bytes.length}${filter} >>\nstream\n`, 'latin1');
  return Buffer.concat([head, bytes, Buffer.from('\nendstream', 'latin1')]);
}

const catalog = '<< /Type /Catalog /Pages 2 0 R >>';
const pages = '<< /Type /Pages /Kids [3 0 R] /Count 1 >>';
const page =
  '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] ' +
  '/Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>';
const font = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>';
const content =
  'BT /F1 18 Tf 72 720 Td (Dental benefits overview) Tj ' +
  '0 -24 Td [(Pre) -250 (ventive ) -250 (dental ) -250 (care is covered.)] TJ ET';

async function run() {
  // 1. Uncompressed content stream.
  {
    const pdf = buildPdf([catalog, pages, page, font, streamObject(content, false)]);
    const pipe = openPipeline({ location: ':memory:' }).value;
    const res = pipe.ingestBytes(pdf, 'plain.pdf');
    assert.ok(res.ok, 'ingest plain pdf');
    const text = pipe.documentText(res.value.documentId) ?? '';
    console.log('  plain.pdf  ->', JSON.stringify(text));
    assert.ok(/dental/i.test(text), 'plain pdf contains "dental"');
    assert.ok(/dental care is covered/i.test(text), 'plain pdf TJ spacing');
    const hits = pipe.search('dental');
    assert.ok(hits.ok && hits.value.totalHits === 1, 'search dental finds plain pdf');
    pipe.close();
  }

  // 2. FlateDecode-compressed content stream.
  {
    const pdf = buildPdf([catalog, pages, page, font, streamObject(content, true)]);
    const pipe = openPipeline({ location: ':memory:' }).value;
    const res = pipe.ingestBytes(pdf, 'flate.pdf');
    assert.ok(res.ok, 'ingest flate pdf');
    const text = pipe.documentText(res.value.documentId) ?? '';
    console.log('  flate.pdf  ->', JSON.stringify(text));
    assert.ok(/dental/i.test(text), 'flate pdf contains "dental"');
    pipe.close();
  }

  // 3. Type0 font with a ToUnicode CMap (2-byte codes -> Unicode).
  {
    const type0 =
      '<< /Type /Font /Subtype /Type0 /BaseFont /F /Encoding /Identity-H ' +
      '/ToUnicode 6 0 R /DescendantFonts [] >>';
    const cmap =
      '/CIDInit /ProcSet findresource begin 12 dict begin begincmap\n' +
      '1 begincodespacerange <0000> <FFFF> endcodespacerange\n' +
      '5 beginbfchar\n' +
      '<0001> <0044>\n<0002> <0045>\n<0003> <004E>\n<0004> <0054>\n<0005> <0041>\n' +
      'endbfchar\nendcmap CMapName currentdict /CMap defineresource pop end end';
    const pageT =
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] ' +
      '/Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>';
    // Codes 1..5 map to D,E,N,T,A -> "DENTA".
    const contentT = 'BT /F1 18 Tf 72 720 Td <00010002000300040005> Tj ET';
    const pdf = buildPdf([catalog, pages, pageT, type0, streamObject(contentT, false), streamObject(cmap, false)]);
    const pipe = openPipeline({ location: ':memory:' }).value;
    const res = pipe.ingestBytes(pdf, 'type0.pdf');
    assert.ok(res.ok, 'ingest type0 pdf');
    const text = pipe.documentText(res.value.documentId) ?? '';
    console.log('  type0.pdf  ->', JSON.stringify(text));
    assert.ok(/DENTA/.test(text), 'type0 ToUnicode mapping');
    pipe.close();
  }

  // 4. A non-PDF disguised / garbage must not crash and must not index binary.
  {
    const junk = Buffer.from('%PDF-1.6\n%\xff\xff\xff\nthis file has no real objects\n', 'latin1');
    const pipe = openPipeline({ location: ':memory:' }).value;
    const res = pipe.ingestBytes(junk, 'broken.pdf');
    assert.ok(res.ok, 'broken pdf still ingests');
    const text = pipe.documentText(res.value.documentId) ?? '';
    console.log('  broken.pdf ->', JSON.stringify(text));
    assert.ok(!/stream|endobj|FlateDecode/.test(text), 'no raw pdf tokens leak into text');
    pipe.close();
  }

  // 5. RC4-encrypted PDF (standard handler, V4/R4, empty user password).
  {
    const PAD = Buffer.from([
      0x28, 0xbf, 0x4e, 0x5e, 0x4e, 0x75, 0x8a, 0x41, 0x64, 0x00, 0x4e, 0x56, 0xff, 0xfa, 0x01, 0x08,
      0x2e, 0x2e, 0x00, 0xb6, 0xd0, 0x68, 0x3e, 0x80, 0x2f, 0x0c, 0xa9, 0xfe, 0x64, 0x53, 0x69, 0x7a,
    ]);
    const rc4 = (key, data) => {
      const s = new Uint8Array(256);
      for (let i = 0; i < 256; i++) s[i] = i;
      let j = 0;
      for (let i = 0; i < 256; i++) {
        j = (j + s[i] + key[i % key.length]) & 0xff;
        [s[i], s[j]] = [s[j], s[i]];
      }
      const out = Buffer.alloc(data.length);
      let a = 0;
      let b = 0;
      for (let k = 0; k < data.length; k++) {
        a = (a + 1) & 0xff;
        b = (b + s[a]) & 0xff;
        [s[a], s[b]] = [s[b], s[a]];
        out[k] = data[k] ^ s[(s[a] + s[b]) & 0xff];
      }
      return out;
    };
    const O = Buffer.alloc(32, 0x11);
    const id = Buffer.from('aabbccddeeff00112233445566778899', 'hex');
    const P = -1068;
    const pBuf = Buffer.alloc(4);
    pBuf.writeInt32LE(P, 0);
    let key = createHash('md5').update(Buffer.concat([PAD, O, pBuf, id])).digest();
    for (let i = 0; i < 50; i++) key = createHash('md5').update(key.subarray(0, 16)).digest();
    key = key.subarray(0, 16);
    const objectKey = (num, gen) =>
      createHash('md5')
        .update(
          Buffer.concat([
            key,
            Buffer.from([num & 0xff, (num >> 8) & 0xff, (num >> 16) & 0xff, gen & 0xff, (gen >> 8) & 0xff]),
          ]),
        )
        .digest()
        .subarray(0, 16);

    const plainContent = 'BT /F1 18 Tf 72 720 Td (Dental claim form enclosed) Tj ET';
    const encrypted = rc4(objectKey(5, 0), Buffer.from(plainContent, 'latin1'));
    const encStream = Buffer.concat([
      Buffer.from(`<< /Length ${encrypted.length} >>\nstream\n`, 'latin1'),
      encrypted,
      Buffer.from('\nendstream', 'latin1'),
    ]);
    const encryptDict =
      '<< /Filter /Standard /V 4 /R 4 /Length 128 /P -1068 ' +
      `/O <${O.toString('hex')}> /U <${Buffer.alloc(32, 0x22).toString('hex')}> ` +
      '/CF << /StdCF << /CFM /V2 /Length 16 >> >> /StmF /StdCF /StrF /StdCF >>';
    const trailerExtra = `/Encrypt 6 0 R /ID [<${id.toString('hex')}><${id.toString('hex')}>]`;
    const pdf = buildPdf([catalog, pages, page, font, encStream, encryptDict], 1, trailerExtra);

    const pipe = openPipeline({ location: ':memory:' }).value;
    const res = pipe.ingestBytes(pdf, 'encrypted.pdf');
    assert.ok(res.ok, 'ingest encrypted pdf');
    const text = pipe.documentText(res.value.documentId) ?? '';
    console.log('  encrypt.pdf->', JSON.stringify(text));
    assert.ok(/dental claim form enclosed/i.test(text), 'RC4 decryption recovers text');
    pipe.close();
  }

  console.log('\nPDF EXTRACTION TEST PASSED');
}

run().catch((error) => {
  console.error('PDF EXTRACTION TEST FAILED');
  console.error(error);
  process.exit(1);
});

