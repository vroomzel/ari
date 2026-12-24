import assert from 'node:assert/strict';
import test from 'node:test';
import { createLearningMaterial, htmlText, publicIPv4, publicURL, readPublicMaterial } from '../server/learning-materials.js';
import { samplePDF } from './fixtures/pdf.js';

test('source reader rejects local, private, credentialed and non-web URLs including numeric aliases', async () => {
  for (const value of ['http://127.0.0.1/a', 'http://2130706433/a', 'http://0x7f000001/a', 'http://10.0.0.1/',
    'http://[::1]/', 'file:///etc/passwd', 'https://example.com:8000/', 'https://user:pass@example.com/', 'http://localhost/']) {
    assert.throws(() => publicURL(value));
    await assert.rejects(readPublicMaterial(value));
  }
  for (const address of ['0.0.0.0', '100.64.1.1', '169.254.169.254', '172.16.2.1', '192.168.1.1', '198.18.0.2', '224.0.0.1', '::ffff:127.0.0.1'])
    assert.equal(publicIPv4(address), false, address);
  assert.equal(publicIPv4('93.184.216.34'), true);
  assert.equal(publicURL('https://example.com/lesson#part').href, 'https://example.com/lesson');
});

test('HTML sources retain text and entities but omit scripts and navigation', () => {
  const result = htmlText('<title>Learning &amp; doing</title><nav>Menus</nav><main><h1>Energy</h1><p>Work &lt; force.</p><script>steal()</script><style>css</style></main>');
  assert.equal(result.title, 'Learning & doing');
  assert.match(result.text, /Energy\n+Work < force\./);
  assert.doesNotMatch(result.text, /steal|Menus|css/);
});

test('notes stay exact and invalid or excessive source content is rejected', async () => {
  const { material: note, file } = await createLearningMaterial({ title: 'My notes', kind: 'note', text: '# Music\nA major scale.' });
  assert.equal(note.text, '# Music\nA major scale.');
  assert.equal(note.kind, 'note');
  assert.equal(file, undefined);
  await assert.rejects(createLearningMaterial({ title: 'Empty', kind: 'note', text: ' ' }));
  await assert.rejects(createLearningMaterial({ title: 'Large', kind: 'note', text: 'a'.repeat(200001) }));
  await assert.rejects(createLearningMaterial({ title: 'Fake', kind: 'pdf', data: Buffer.from('not a pdf').toString('base64') }));
});

test('PDF uploads extract page-referenced text and preserve original bytes', async () => {
  const source = samplePDF();
  const data = `data:application/pdf;base64,${source.toString('base64')}`;
  const { material, file } = await createLearningMaterial({ title: 'Scale notes', kind: 'pdf', data, filename: '../notes.pdf' });
  assert.match(material.text, /\[Page 1\]/);
  assert.match(material.text, /major scale has seven notes/);
  assert.deepEqual(file, source);
  assert.equal(material.filename, 'notes.pdf');
});
