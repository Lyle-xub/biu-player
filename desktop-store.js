const fs = require('node:fs');

function readJsonStore(file, fallback) {
  for (const candidate of [file, file + '.bak']) {
    try {
      const value = JSON.parse(fs.readFileSync(candidate, 'utf8'));
      if (value && typeof value === 'object' && !Array.isArray(value)) return value;
    } catch { /* Fall back to the last valid copy. */ }
  }
  return fallback;
}

// One writer per file. Background writes stage asynchronously; publication and
// the revision check occur together so a queued write cannot replace a flush.
function createStoreWriter(file, read, { delay = 300, onError = () => {}, encodeAsync } = {}) {
  let revision = 0, saved = 0, timer = null, writing = false, retries = 0;
  const names = base => [file + base, file + '.bak' + base];
  const destinations = [file, file + '.bak'];
  const encode = () => {
    const json = JSON.stringify(read() ?? null);
    return typeof Buffer !== 'undefined' ? Buffer.from(json, 'utf8') : json;
  };
  const cleanup = files => {
    for (const name of files) {
      try { fs.unlinkSync(name); } catch { /* Best-effort cleanup of staging files. */ }
    }
  };
  const publish = staged => {
    fs.renameSync(staged[0], destinations[0]);
    // The primary has already committed. A backup failure must not cause the
    // caller to roll back in-memory data past the on-disk state.
    try { fs.renameSync(staged[1], destinations[1]); }
    catch (error) { cleanup([staged[1]]); onError(error); }
  };
  function schedule(wait = delay) {
    clearTimeout(timer);
    timer = setTimeout(() => { timer = null; void write(); }, wait);
    timer.unref?.();
  }
  async function write() {
    if (writing || saved === revision) return;
    writing = true;
    const writingRevision = revision;
    const staged = names('.background.tmp');
    let published = false;
    try {
      const data = encodeAsync ? await encodeAsync(read() ?? null) : encode();
      if (writingRevision !== revision) return;
      // Wait for both writes even if one fails, so there are no outstanding
      // users of the staging files when the next write starts.
      const results = await Promise.allSettled(staged.map(name => fs.promises.writeFile(name, data)));
      const failure = results.find(result => result.status === 'rejected');
      if (failure) throw failure.reason;
      if (writingRevision === revision) {
        publish(staged);
        published = true;
        saved = writingRevision;
        retries = 0;
      }
    } catch (error) {
      onError(error);
      if (saved !== revision && revision === writingRevision && retries < 3) {
        retries += 1;
        if (!timer) schedule(Math.max(50, delay) * retries);
      }
    } finally {
      if (!published) cleanup(staged);
      writing = false;
      if (saved !== revision && revision !== writingRevision && !timer) {
        retries = 0;
        schedule();
      }
    }
  }
  function flush() {
    clearTimeout(timer); timer = null;
    retries = 0;
    // Also covers explicit transactions whose caller has just set new data.
    revision++;
    const staged = names('.tmp');
    try {
      const data = encode();
      for (const name of staged) fs.writeFileSync(name, data);
      publish(staged);
      saved = revision;
      return true;
    } catch (error) { cleanup(staged); onError(error); return false; }
  }
  return {
    changed() { revision++; retries = 0; schedule(); },
    flush,
    flushPending: () => saved === revision || flush(),
  };
}

module.exports = { createStoreWriter, readJsonStore };
