/**
 * Own-source DOM checks, not browser automation or end-to-end rendering.
 * jsdom executes studio/app.js with fixture HTTP responses and stubbed canvas
 * /image decoding. The separate Python HTTP tests exercise the real renderer.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {JSDOM, VirtualConsole} = require('jsdom');

const root = path.resolve(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'studio/index.html'), 'utf8');
const source = fs.readFileSync(path.join(root, 'studio/app.js'), 'utf8');
const fixtures = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/studio_presets.json'), 'utf8'));
const clone = value => JSON.parse(JSON.stringify(value));
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

async function waitFor(predicate, description, timeout=2500) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await pause(4);
  }
  throw new Error(`Timed out: ${description}`);
}

async function makeStudio(t) {
  const virtualConsole = new VirtualConsole();
  const errors = [];
  virtualConsole.on('jsdomError', error => errors.push(error.message));
  const dom = new JSDOM(html, {
    url:'http://127.0.0.1:8040/',
    runScripts:'outside-only',
    pretendToBeVisual:true,
    virtualConsole,
  });
  t.after(() => dom.window.close());
  const {window} = dom;
  const document = window.document;
  const calls = [], draws = [], pending = [];
  const controls = {defer:false, failNext:false, active:0, maxActive:0};
  let urlCounter = 0;
  const nativeTimeout = window.setTimeout.bind(window);
  window.setTimeout = (fn, delay, ...args) => nativeTimeout(fn, Math.min(delay, 8), ...args);
  window.URL.createObjectURL = () => `blob:tide-test-${++urlCounter}`;
  window.URL.revokeObjectURL = () => {};
  window.HTMLCanvasElement.prototype.getContext = () => ({
    drawImage(image) {draws.push(image.src);},
  });
  window.HTMLCanvasElement.prototype.setPointerCapture = () => {};
  window.HTMLAnchorElement.prototype.click = () => {};
  window.Image = class {
    set src(value) {this._src=value; queueMicrotask(() => this.onload?.());}
    get src() {return this._src;}
  };
  const imageResponse = () => ({
    ok:true,
    headers:{get:name => name==='X-Render-Ms'?'12':'0'},
    blob:async () => new window.Blob(['fixture-image'],{type:'image/png'}),
  });
  window.fetch = async (url, options={}) => {
    const payload = options.body ? JSON.parse(options.body) : null;
    calls.push({url,payload});
    if (url==='/api/presets') return {ok:true,json:async () => clone(fixtures)};
    if (url==='/api/validate') {
      if (!payload.scene || !payload.scene.root || payload.scene.version===99) {
        return {ok:false,json:async () => ({error:'Fixture API rejected the scene schema.'})};
      }
      return {ok:true,json:async () => ({valid:true})};
    }
    if (url==='/api/render') {
      controls.active++;
      controls.maxActive=Math.max(controls.maxActive,controls.active);
      if (controls.failNext) {
        controls.failNext=false; controls.active--;
        return {ok:false,json:async () => ({error:'Fixture renderer could not evaluate this scene.'})};
      }
      if (controls.defer) {
        return new Promise(resolve => pending.push({payload,resolve:() => {
          controls.active--; resolve(imageResponse());
        }}));
      }
      controls.active--;
      return imageResponse();
    }
    if (url==='/api/export') return {ok:true,text:async () => 'v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n'};
    throw Error(`Unexpected fixture endpoint: ${url}`);
  };
  window.eval(source);
  await waitFor(() => document.getElementById('render-status').textContent==='Preview ready', 'initial CPU preview fixture');
  assert.equal(errors.length,0,errors.join('\n'));
  const byId = id => document.getElementById(id);
  const scene = () => JSON.parse(byId('json-editor').value);
  const click = id => byId(id).click();
  const idle = () => waitFor(() => byId('busy').hidden && byId('render-status').textContent==='Preview ready', 'preview idle');
  const apply = async value => {
    byId('json-editor').value=JSON.stringify(value);
    click('apply-btn');
    await waitFor(() => byId('json-editor').value.includes('\n'), 'applied JSON formatting');
    await pause(12); await idle();
  };
  return {window,document,byId,scene,click,idle,apply,calls,draws,pending,controls,errors};
}

test('preset selection replaces the scene, resets selection and renders its JSON', async t => {
  const app = await makeStudio(t);
  assert.equal(app.scene().root.type,'difference');
  app.document.querySelector('[data-id="bloom"]').click();
  assert.equal(app.scene().root.type,'smooth_union');
  assert.equal(app.byId('node-path').textContent,'root');
  assert.equal(app.byId('view-title').textContent,'Soft union');
  await pause(12); await app.idle();
  const render=app.calls.filter(call => call.url==='/api/render').at(-1);
  assert.equal(render.payload.scene.root.type,'smooth_union');
  assert.equal(app.document.querySelectorAll('.preset.active').length,1);
});

test('inspector edits applied geometry; blank numbers do not mutate it; undo restores it', async t => {
  const app = await makeStudio(t);
  app.document.querySelectorAll('.tree-node')[1].click();
  const original=app.scene().root.children[0].radius;
  const group=[...app.document.querySelectorAll('.field-group')]
    .find(element => element.querySelector('label')?.textContent==='Radius');
  const input=group.querySelector('input');
  input.value='.81';
  input.dispatchEvent(new app.window.Event('change',{bubbles:true}));
  assert.equal(app.scene().root.children[0].radius,.81);
  const fresh=[...app.document.querySelectorAll('.field-group')]
    .find(element => element.querySelector('label')?.textContent==='Radius').querySelector('input');
  fresh.value='';
  fresh.dispatchEvent(new app.window.Event('change',{bubbles:true}));
  assert.equal(app.scene().root.children[0].radius,.81);
  assert.match(app.byId('error').textContent,/Enter a number/);
  app.click('undo-btn');
  assert.equal(app.scene().root.children[0].radius,original);
});

test('nested duplication stays in its parent and preserves ancestor transforms', async t => {
  const app=await makeStudio(t);
  const data=clone(fixtures[0].scene);
  data.root={type:'transform',center:[2,1,0],rotation:[0,0,30],scale:[1,2,1],
    child:{type:'union',children:[
      {type:'sphere',radius:.5,center:[.2,0,0],material:0},
      {type:'box',size:[1,1,1],center:[-1,0,0],material:1},
    ]}};
  await app.apply(data);
  app.document.querySelectorAll('.tree-node')[2].click();
  assert.equal(app.byId('node-path').textContent,'root.child.children[0]');
  app.click('duplicate-btn');
  const output=app.scene();
  assert.equal(output.root.type,'transform');
  assert.deepEqual(output.root.center,[2,1,0]);
  assert.deepEqual(output.root.rotation,[0,0,30]);
  assert.deepEqual(output.root.scale,[1,2,1]);
  assert.equal(output.root.child.children.length,3);
  assert.deepEqual(output.root.child.children[0],data.root.child.children[0]);
  assert.equal(output.root.child.children[1].center[0],1.4);
  assert.equal(app.byId('node-path').textContent,'root.child.children[1]');
  app.click('undo-btn');
  assert.deepEqual(app.scene(),data);
});

test('removing the second Boolean child preserves parent transforms and material', async t => {
  const app=await makeStudio(t);
  const data=clone(fixtures[0].scene);
  data.root={type:'union',center:[1,0,0],rotation:[0,25,0],material:1,
    children:[{type:'sphere',radius:1},{type:'box',size:[1,1,1]}]};
  await app.apply(data);
  app.document.querySelectorAll('.tree-node')[2].click();
  app.click('delete-btn');
  const output=app.scene().root;
  assert.equal(output.type,'transform');
  assert.deepEqual(output.center,[1,0,0]);
  assert.deepEqual(output.rotation,[0,25,0]);
  assert.equal(output.material,1);
  assert.deepEqual(output.child,{type:'sphere',radius:1});
});

test('local structural edits preserve scenes with part or relationship references', async t => {
  for (const metadata of ['assembly','modeling','access']) {
    await t.test(metadata, async st => {
      const app=await makeStudio(st);
      const data=clone(fixtures[0].scene);
      data.root={type:'union',children:[
        {type:'sphere',radius:.5,center:[-2,0,0],material:0},
        {type:'box',size:[1,1,1],center:[2,0,0],material:1},
      ]};
      data[metadata]=metadata==='assembly'
        ? {parts:[{id:'first',path:'/root/children/0'},{id:'second',path:'/root/children/1'}],constraints:[]}
        : metadata==='modeling' ? {features:[],constraints:[]} : {routes:[]};
      await app.apply(data);
      const before=app.scene();
      const renderCalls=app.calls.filter(call=>call.url==='/api/render').length;
      app.document.querySelectorAll('.tree-node')[1].click();
      for (const button of ['add-btn','duplicate-btn','delete-btn']) {
        app.click(button);
        assert.deepEqual(app.scene(),before,`${metadata}: ${button} changed a declared scene`);
        assert.match(app.byId('error').textContent,/part or relationship references/);
        assert.match(app.byId('error').textContent,/construction tool/);
      }
      app.document.querySelectorAll('.tree-node')[0].click();
      const operation=[...app.document.querySelectorAll('.field-group')]
        .find(element=>element.querySelector('label')?.textContent==='Operation').querySelector('select');
      operation.value='difference';
      operation.dispatchEvent(new app.window.Event('change',{bubbles:true}));
      assert.deepEqual(app.scene(),before,`${metadata}: changing the Boolean type invalidated part paths`);
      const refreshed=[...app.document.querySelectorAll('.field-group')]
        .find(element=>element.querySelector('label')?.textContent==='Operation').querySelector('select');
      assert.equal(refreshed.value,'union','the inspector must show the unchanged operation');
      assert.equal(app.calls.filter(call=>call.url==='/api/render').length,renderCalls);
      app.click('undo-btn');
      assert.deepEqual(app.scene(),fixtures[0].scene,'refused operations must not consume undo entries');
    });
  }
});

test('declared scenes retain scalar editing and explicit JSON authoring', async t => {
  const app=await makeStudio(t);
  const data=clone(fixtures[0].scene);
  data.root={type:'union',children:[
    {type:'sphere',radius:.5,center:[-2,0,0],material:0},
    {type:'box',size:[1,1,1],center:[2,0,0],material:1},
  ]};
  data.assembly={parts:[{id:'first',path:'/root/children/0'},{id:'second',path:'/root/children/1'}],constraints:[]};
  data.modeling={features:[{id:'center',part:'first',type:'sphere_center'}],constraints:[]};
  await app.apply(data);
  app.document.querySelectorAll('.tree-node')[1].click();
  const radius=[...app.document.querySelectorAll('.field-group')]
    .find(element=>element.querySelector('label')?.textContent==='Radius').querySelector('input');
  radius.value='.75';
  radius.dispatchEvent(new app.window.Event('change',{bubbles:true}));
  assert.equal(app.scene().root.children[0].radius,.75);
  assert.deepEqual(app.scene().assembly,data.assembly);
  assert.deepEqual(app.scene().modeling,data.modeling);
  app.click('undo-btn');
  assert.deepEqual(app.scene(),data);
  const authored=clone(data);
  authored.root.children.push({type:'cylinder',radius:.2,height:1,center:[0,3,0]});
  authored.assembly.parts.push({id:'pipe',path:'/root/children/2'});
  await app.apply(authored);
  assert.deepEqual(app.scene(),authored);
  assert.deepEqual(app.calls.filter(call=>call.url==='/api/validate').at(-1).payload.scene,authored);
});

test('bad JSON and a schema rejection leave the applied scene unchanged', async t => {
  const app=await makeStudio(t);
  const original=app.scene();
  const validations=app.calls.filter(call => call.url==='/api/validate').length;
  app.byId('json-editor').value='{ this is invalid';
  app.click('apply-btn');
  await pause(1);
  assert.equal(app.byId('error').hidden,false);
  assert.equal(app.calls.filter(call => call.url==='/api/validate').length,validations);
  app.click('render-btn'); await pause(12); await app.idle();
  assert.deepEqual(app.calls.filter(call => call.url==='/api/render').at(-1).payload.scene,original);
  app.byId('json-editor').value=JSON.stringify({...original,version:99});
  app.click('apply-btn'); await pause(4);
  assert.match(app.byId('error').textContent,/rejected the scene schema/);
  app.click('render-btn'); await pause(12); await app.idle();
  assert.deepEqual(app.calls.filter(call => call.url==='/api/render').at(-1).payload.scene,original);
});

test('opening one-material and omitted-material scenes keeps Add valid', async t => {
  const app=await makeStudio(t);
  for (const materials of [[{name:'Only ivory',color:[.8,.8,.7]}],undefined]) {
    const data={version:1,bounds:[[-4,-4,-4],[4,4,4]],root:{type:'sphere',radius:1}};
    if (materials) data.materials=materials;
    const text=JSON.stringify(data);
    const input=app.byId('open-file');
    Object.defineProperty(input,'files',{configurable:true,value:[{
      name:'minimal.json',size:text.length,text:async () => text,
    }]});
    input.dispatchEvent(new app.window.Event('change',{bubbles:true}));
    await waitFor(() => app.byId('project-name').textContent==='minimal', 'opened file label');
    await pause(12); await app.idle();
    app.byId('shape-picker').value='sphere';
    app.click('add-btn');
    const result=app.scene();
    assert.equal(result.materials.length,1);
    assert.equal(result.root.type,'union');
    assert.equal(result.root.children[1].material,0);
    if (!materials) assert.deepEqual(result.materials[0].color,[.76,.8,.78]);
  }
});

test('in-flight renders coalesce to the latest scene and clear busy state after failure', async t => {
  const app=await makeStudio(t);
  app.controls.defer=true;
  app.click('render-btn');
  await waitFor(() => app.pending.length===1, 'first deferred render');
  assert.equal(app.byId('busy').hidden,false);
  app.document.querySelector('[data-id="bloom"]').click();
  app.click('front-btn');
  app.click('iso-btn');
  await pause(16);
  assert.equal(app.pending.length,1,'only one request may remain in flight');
  app.pending[0].resolve();
  await waitFor(() => app.pending.length===2, 'coalesced latest render');
  assert.equal(app.pending[1].payload.scene.root.type,'smooth_union');
  assert.equal(app.pending[1].payload.camera.yaw,Math.PI/4);
  assert.equal(app.controls.maxActive,1);
  app.pending[1].resolve();
  await app.idle();
  app.controls.defer=false;
  app.controls.failNext=true;
  app.click('render-btn');
  await waitFor(() => app.byId('render-status').textContent==='Check scene', 'failed preview status');
  assert.equal(app.byId('busy').hidden,true);
  assert.match(app.byId('error').textContent,/Fixture renderer/);
  app.click('render-btn'); await pause(12); await app.idle();
  assert.equal(app.byId('error').hidden,true);
  assert.equal(app.errors.length,0,app.errors.join('\n'));
});
