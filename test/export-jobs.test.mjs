import test from 'node:test';
import assert from 'node:assert/strict';
import { createExportJobs } from '../extension/export-jobs.js';
import { defaultExportModels, exportConfig, storedExportConfig } from '../extension/export-config.js';

const click = { type: 'export:go', tabId: 7, videoId: '0123456789A', targetLanguage: 'it', limitUsd: 0.1 };
const url = 'http://127.0.0.1:43187/export-download/' + 'a'.repeat(64);

function fixture() {
  const storage = {}, alarms = new Map(), downloads = [], calls = [];
  const f = { state: 'running', videoId: click.videoId, ticket: url };
  const chrome = {
    storage: { local: {
      get: async key => structuredClone(key === null ? storage : { [key]: storage[key] }),
      set: async fields => Object.assign(storage, structuredClone(fields)),
      remove: async key => { delete storage[key]; },
    } },
    alarms: { get: async k => alarms.get(k), create: async (k, opts) => alarms.set(k, opts), clear: async k => alarms.delete(k) },
    tabs: {get: async () => ({ active: true, url: 'https://www.youtube.com/watch?v=' + f.videoId })},
    downloads: {
      search: async q => downloads.filter(d => q.id !== undefined ? d.id === q.id : d.url === q.url),
      download: async options => {
        downloads.push({ ...options, id: downloads.length + 1, state:'in_progress' });
        return downloads.length;
      },
    },
  };
  let spec;
  async function api(op, body) {
    calls.push({ op, body });
    if (op === 'export/start') spec = body;
    if (f.failure) throw typeof f.failure === 'string' ? new Error(f.failure) : f.failure;
    if (op === 'export/ticket') return { url:f.ticket, filename:'youtube_video_it.zip' };
    return { jobId: spec.jobId, videoId: spec.videoId, targetLanguage: spec.targetLanguage,
      state: f.state, phase:'translation', done:1,total:3, confirmedUsd:0.01,estimatedUsd:0.02 };
  }
  const restart = () => createExportJobs(chrome,api);
  return Object.assign(f, { calls, storage, downloads, alarms, restart, jobs:restart() });
}

test('simultaneous clicks start one paid job, and an alarm downloads the ZIP with a closed popup', async () => {
  const f = fixture();
  f.storage.exportPreferences = {ttsBackend:'obsolete-offline-engine', models:{translation:'example/model'}};
  const [a,b] = await Promise.all([f.jobs.handle(click), f.jobs.handle(click)]);
  assert.equal(a.jobId,b.jobId);
  assert.equal(f.calls.filter(c=>c.op==='export/start').length,1);
  assert.deepEqual(f.calls[0].body.models, {...defaultExportModels, translation:'example/model'});
  assert.equal(f.calls[0].body.ttsBackend,'openrouter');
  assert.equal(f.calls[0].body.limitUsd,0.1);
  const [key] = f.alarms.keys();
  f.state = 'complete';
  const afterRestart = f.restart();
  await afterRestart.poll(key);
  await afterRestart.poll(key);
  assert.equal(f.downloads.length,1);
  assert.equal(f.downloads[0].filename,'youtube_video_it.zip');
  f.downloads[0].state='complete';
  await afterRestart.poll(key);
  assert.equal(f.alarms.size,0);
  assert.equal((await afterRestart.handle({...click,type:'export:inspect'})).delivery,'complete');
});

test('worker restart in the download handoff finds the existing file by ticket URL',async()=>{
  const f = fixture(); await f.jobs.handle(click);
  const [key] = f.alarms.keys();
  f.state='complete';
  f.storage[key].status.state='complete';
  f.storage[key].ticketUrl=url;
  f.downloads.push({id:42,state:'complete',url});
  await f.restart().poll(key);
  assert.equal(f.downloads.length,1);
  assert.equal(f.storage[key].downloadId,42);
  assert.equal(f.storage[key].ticketUrl,undefined);
});

test('resume reuses the backend job and new limit; unknown first response replays the original request',async()=>{
  const f = fixture(); f.failure = 'offline';
  const first = await f.jobs.handle(click);
  assert.equal(first.state,'interrupted');
  f.failure=''; f.state='failed';
  await f.jobs.handle({...click,limitUsd:0.2});
  const starts=f.calls.filter(c=>c.op==='export/start');
  assert.equal(starts.length,2);
  assert.deepEqual(starts[0].body,starts[1].body);
  f.state='running';
  await f.jobs.handle({...click,limitUsd:0.2});
  assert.deepEqual(f.calls.find(c=>c.op==='export/resume').body,{jobId:first.jobId,limitUsd:0.2});
});

test('stale tab, invalid settings and foreign download addresses cannot initiate the wrong operation', async()=>{
  const f=fixture();
  f.videoId='abcdefghijk';
  await assert.rejects(f.jobs.handle(click), /video/);
  assert.equal(f.calls.length,0);
  assert.throws(()=>exportConfig({models:{enhancement:'https://example.com'}}),/ID modello/);
  f.videoId=click.videoId;
  f.state='complete';f.ticket='https://invalid.example/file.zip';
  const status=await f.jobs.handle(click);
  assert.equal(status.delivery,'error');
  assert.equal(f.downloads.length,0);
});

test('a lost resume reply survives a worker restart without replaying the paid operation',async()=>{
  const f=fixture();f.state='failed';
  const original=await f.jobs.handle(click);
  f.failure='Connection lost while resuming';
  const uncertain=await f.jobs.handle({...click,limitUsd:0.2});
  assert.equal(uncertain.state,'queued');
  assert.equal(uncertain.pollError,f.failure);
  const [key]=f.alarms.keys();
  assert.equal(f.storage[key].spec.limitUsd,0.2);
  f.failure=null;f.state='complete';
  const w=f.restart();await w.restore();await w.poll(key);
  assert.equal(f.downloads.length,1);
  assert.equal(f.calls.filter(c=>c.op==='export/resume').length,1);
  assert.equal(f.calls.filter(c=>c.op==='export/start').length,1);
  assert.equal(f.storage[key].spec.jobId,original.jobId);
});

test('missing backend jobs are forgotten without silently incurring a replacement export',async()=>{
  for (const previous of ['failed','complete']) {
    const f=fixture();f.state=previous;const original=await f.jobs.handle(click);
    if (previous==='complete') {
      f.downloads[0].state='complete';
      await f.jobs.handle({...click,type:'export:inspect'});
    }
    f.failure=Object.assign(new Error('Export job not found.'),{status:400});
    assert.equal(await f.jobs.handle(click),null);
    assert.equal(await f.jobs.handle({...click,type:'export:inspect'}),null);
    assert.equal(f.alarms.size,0);
    assert.equal(f.calls.filter(c=>c.op==='export/start').length,1);
    f.failure=null;f.state='running';
    const fresh=await f.jobs.handle(click);
    assert.notEqual(fresh.jobId,original.jobId);
  }
});

test('an unfinished start from a retired backend cannot silently become a paid cloud export', async () => {
  const f = fixture();
  f.failure = 'Offline';
  await f.jobs.handle(click);
  const key = Object.keys(f.storage).find(k => k.startsWith('traccia:export:'));
  f.storage[key].spec.ttsBackend = 'obsolete-offline-engine';
  f.storage[key].status.state = 'queued';
  f.calls.length = 0;
  f.failure = null;
  await f.restart().poll(key);
  assert.equal(f.storage[key], undefined);
  assert.equal(f.calls.length, 0);
});

test('new Gemini exports capture the popup voice and keep it across worker restarts', async () => {
  const f = fixture();
  f.storage.exportPreferences = {models:{tts:'fish-audio/drama-3'}};
  const job = await f.jobs.handle({...click, voice:'Kore'});
  const request = f.calls.find(call => call.op === 'export/start').body;
  assert.equal(request.voice, 'Kore');
  assert.equal(request.models.tts, 'google/gemini-3.8-flash-lite-tts');
  assert.equal(request.speechMode, 'continuous');
  const status = await f.restart().handle({...click, type:'export:inspect', voice:'Charon'});
  assert.equal(status.jobId, job.jobId);
  assert.equal(status.sameConfig, false);
  assert.equal(f.calls.filter(call => call.op === 'export/start').length, 1);
});

test('contextual export defaults migrate old presets while keeping custom and explicitly saved models', () => {
  const models = {enhancement:'google/gemma-4-26b-a4b-it',translation:'qwen/qwen4-35b-a3b',validation:'example/custom'};
  const current = storedExportConfig({models,voiceConfigVersion:1});
  assert.equal(current.models.translation, 'openai/gpt-5.4-mini');
  assert.equal(current.models.enhancement, 'openai/gpt-5.4-mini');
  assert.equal(current.models.validation, 'example/custom');
  assert.equal(storedExportConfig({models,contextualTextDefaults:true}).models.translation, models.translation);
});
