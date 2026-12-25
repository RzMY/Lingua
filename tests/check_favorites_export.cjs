/** node tests/check_favorites_export.cjs [playwright-module] [base-url] */
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const engines = require(process.argv[2] || 'playwright');
const base = process.argv[3] || 'http://127.0.0.1:5173';
const out = path.resolve('.cache/favorites-export');
const { unzipSync } = require('fflate');

(async () => {
  await fs.mkdir(out, { recursive: true });
  for (const name of ['chromium', 'webkit']) {
    const browser = await engines[name].launch({ headless: true });
    const watchdog = setTimeout(() => { console.error(name, 'export timeout'); void browser.close(); }, 40000);
    try {
      const page = await browser.newPage({ viewport: { width: 320, height: 680 }, reducedMotion: 'reduce' });
      page.setDefaultTimeout(9000);
      const errors = [];
      page.on('pageerror', (error) => errors.push(error.message));
      await page.goto(base + '/index.html#favorites');
      await page.locator('.fav-blank').waitFor();
      await page.evaluate(async () => {
        const { Track } = await import('/js/track.js');
        const { writeBatch } = await import('/js/store.js');
        const { favoriteDraft } = await import('/js/favorites.js');
        const { encodeWav } = await import('/js/workbench-media.js');
        const id = 'export-lesson';
        const track = Track.fromData({ id, title: 'Listening', lang: { code: 'en' }, audio: { duration: 16 },
          sentences: [{ text: 'Keep going.', start: 11, end: 14, wordTiming: true, translations: { 'zh-CN': '坚持下去。' },
            words: [{ text: 'Keep', pos: 'verb', read: 'kiːp', start: 11.6, end: 12.4, lemma: 'keep', conj: '原形' },
              { text: 'going', pos: 'verb', start: 12.4, end: 14, lemma: 'go', conj: '现在分词' }] }] });
        const word = favoriteDraft({ track, i: 0, j: 0, lang: 'zh-CN', meaning: {
          gloss: '坚持', note: '继续某个动作', forms: [{ text: 'kept', gloss: '过去式' }] } });
        const sentence = favoriteDraft({ track, i: 0, lang: 'zh-CN' });
        const missing = Track.fromData({ id: 'deleted', title: '旧课文', lang: { code: 'ja' },
          sentences: Array.from({ length: 62 }, (_, i) => ({ text: 'こんにちは ' + i, start: i, end: i + 1 })) });
        const others = missing.sentences.map((_, i) => favoriteDraft({ track: missing, i }));
        const clip = encodeWav([Float32Array.from({ length: 16000 * 16 }, (_, i) =>
          i >= 16000 * 11.6 && i < 16000 * 12.4 ? .3 * Math.sin(i * .19) : 0)]);
        const row = (value) => [{ key: id, track: id, value }];
        await writeBatch({
          tracks: row({ id, duration: 16, audio: { name: 'lesson.wav' } }), data: row(track.raw),
          audio: row({ storage: 'chunks-v1', prefix: id + '|media', count: 1, type: clip.type, size: clip.size }),
          audioChunks: [{ key: id + '|media|0', value: await clip.arrayBuffer(), track: id }],
          chat: [{ key: id + '|0', track: id, value: { text: 'Keep going.', msgs: [
            { role: 'user', content: 'private prompt' }, { role: 'assistant', content: '**祈使句** <img onerror=alert(1)>' },
          ] } }],
          favorites: [word, sentence, ...others].map((value) => ({ key: value.id, track: value.track, value })),
        });
      });
      await page.reload();
      await page.locator('.fav-card').first().waitFor();
      const button = (name) => page.getByRole('button', { name, exact: true });
      const download = async (ext, stem = name) => {
        const saved = page.waitForEvent('download');
        await button('开始导出').click();
        const file = await saved;
        assert.ok(file.suggestedFilename().endsWith('.' + ext));
        const target = path.join(out, stem + '.' + ext);
        await file.saveAs(target);
        return fs.readFile(target);
      };
      await button('导出').click();
      assert.equal(await button('下一步').isDisabled(), true);
      await button('全选').click();
      await page.getByText('已选 64 / 64').waitFor();
      await button('下一步').click();
      const formats = page.getByRole('radiogroup', { name: '导出格式' });
      assert.deepEqual(await formats.locator('label').allTextContents(), ['Anki', 'TXT', 'CSV', 'JSON']);
      assert.equal(await formats.getByRole('radio', { name: 'Anki', exact: true }).isChecked(), true);
      await button('返回').click();
      await button('加载更多').last().click();
      assert.equal(await page.locator('.fav-export-list :checked').count(), 64);
      await button('关闭').click();
      await page.getByRole('searchbox').fill('keep');
      await page.waitForFunction(() => document.querySelectorAll('.fav-card').length === 2);
      await button('导出').click();
      await page.locator('.fav-export-list input').first().check();
      await button('下一步').click();
      await page.locator('[value=json]').check();
      const json = JSON.parse(await download('json'));
      assert.equal(json.length, 1);
      assert.equal(json[0].translation, '坚持下去。');
      assert.equal(json[0].learning.explanations[0].question, '');
      await button('返回').click();
      await button('全选').click();
      await button('下一步').click();
      await page.screenshot({ path: path.join(out, name + '-formats.png') });
      assert.equal(await page.locator('.sheet').evaluate((s) => s.scrollWidth > s.clientWidth + 1), false);
      const zip = unzipSync(await download('apkg'));
      assert.equal(Object.keys(JSON.parse(new TextDecoder().decode(zip.media))).length, 2);
      // Windows WebKit lacks Web Audio. Decode both engines' MP3s in Chromium.
      const decoder = name === 'chromium' ? null : await engines.chromium.launch({ headless: true });
      const decodePage = decoder ? await decoder.newPage() : page;
      const lengths = await decodePage.evaluate(async (tracks) => {
        const ctx = new OfflineAudioContext(1, 1, 24000);
        const durations = [];
        for (const track of tracks) {
          const buffer = await ctx.decodeAudioData(Uint8Array.from(track).buffer);
          const pcm = buffer.getChannelData(0);
          if (!pcm.some((v) => v > .1)) throw Error('empty recording');
          durations.push(buffer.duration);
        }
        return durations.sort();
      }, [[...zip[0]], [...zip[1]]]).finally(() => decoder?.close());
      assert.ok(lengths[0] > .9 && lengths[0] < 1.1 && lengths[1] >= 3 && lengths[1] < 3.2);
      await button('返回').click();
      await button('关闭').click();
      await button('查看收藏详情：Keep').click();
      await page.locator('.fav-detail textarea').fill('未保存\n第二行');
      await page.locator('.sheet-acts .fav-export-button').click();
      assert.deepEqual(await formats.locator('label').allTextContents(), ['Anki', 'TXT', 'CSV', 'JSON']);
      const detail = unzipSync(await download('apkg', name + '-detail'));
      assert.equal(Object.keys(JSON.parse(new TextDecoder().decode(detail.media))).length, 1);
      await page.locator('[value=csv]').check();
      assert.match((await download('csv')).toString(), /"未保存\n第二行"/);
      await page.locator('[value=txt]').check();
      const txt = (await download('txt')).toString();
      assert.match(txt, /^Keep\t.*未保存 第二行/);
      assert.doesNotMatch(txt, /\n|private prompt/);
      await button('关闭').click();
      assert.equal(await page.locator('.fav-detail textarea').inputValue(), '未保存\n第二行');
      await button('关闭').click();
      await button('放弃更改').click();
      assert.deepEqual(errors, []);
      console.log(name, 'favorite exports passed', lengths);
    } finally { clearTimeout(watchdog); await browser.close(); }
  }
})().catch((error) => { console.error(error); process.exitCode = 1; });
