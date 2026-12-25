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
  const controls = {defer:false, failNext:false, active:0, maxActive:0, handlers:{}};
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
    if (controls.handlers[url]) return controls.handlers[url](payload);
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
    if (url==='/api/inspect') return jsonResponse({revision:'fixture-current-revision',parts:clone(payload.scene.assembly?.parts||[])});
    if (url==='/api/construct') {
      const scene=clone(payload.scene);
      scene.assembly ||= {parts:[],constraints:[]};
      for (const operation of payload.request.operations||[]) {
        let node=operation.node?clone(operation.node):null;
        if (operation.op==='duplicate_part') {
          const source=scene.assembly.parts.find(p=>p.id===operation.source_part);
          node=clone(atPointer(scene,source.path));
          node.translate=operation.delta.map((d,i)=>d+(node.translate||node.center||[0,0,0])[i]);
          delete node.center;
        }
        const index=scene.root.children.length;
        scene.root.children.push(node);
        scene.assembly.parts.push({id:operation.id,path:'/root/children/'+index,...(operation.role?{role:operation.role}:{})});
      }
      if (payload.request.add_features||payload.request.add_constraints) {
        scene.modeling ||= {features:[],constraints:[]};
        scene.modeling.features.push(...clone(payload.request.add_features||[]));
        scene.modeling.constraints.push(...clone(payload.request.add_constraints||[]));
      }
      return jsonResponse({applied:true,scene,revision:'fixture-next-revision'});
    }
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

function jsonResponse(value) {return {ok:true,json:async()=>clone(value)};}
function atPointer(document,pointer) {return pointer.split('/').slice(1).reduce((node,key)=>node[key],document);}
function namedScene() {
  const scene=clone(fixtures[0].scene);
  scene.root={type:'union',children:[{type:'box',size:[1,1,1],material:0}]};
  scene.assembly={parts:[{id:'base',path:'/root/children/0',role:'support'}],constraints:[]};
  return scene;
}
function change(app,id,value) {app.byId(id).value=String(value);app.byId(id).dispatchEvent(new app.window.Event('change',{bubbles:true}));}
async function actionDone(app,label) {await waitFor(()=>app.byId('build-status').textContent.includes(label),label);await pause(12);}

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

test('Build seeds an undoable named model; profiles, revolves and sweeps call guarded construction', async t => {
  const app=await makeStudio(t),original=app.scene();
  app.click('new-btn');
  assert.equal(app.byId('build-panel').hidden,false);
  assert.equal(app.byId('construct-btn').disabled,true,'nonunion presets must not be silently regrouped');
  app.byId('part-id').value='bracket';
  app.click('new-model-btn');
  await actionDone(app,'Started model with bracket');
  const seeded=app.scene();
  assert.equal(seeded.root.type,'union');
  assert.equal(seeded.root.children[0].type,'extrude');
  assert.equal(seeded.root.children[0].profile.points.length,6);
  assert.deepEqual(seeded.assembly.parts,[{id:'bracket',path:'/root/children/0',role:'body'}]);
  assert.ok(seeded.bounds.flat().every(Number.isFinite));
  assert.equal(app.byId('construct-btn').disabled,false);
  app.click('undo-btn');
  assert.deepEqual(app.scene(),original);
  await app.apply(seeded);
  change(app,'build-kind','revolve');
  app.byId('part-id').value='vase';
  const point=app.byId('sketch').querySelector('[data-point="1"]');
  point.dispatchEvent(new app.window.KeyboardEvent('keydown',{key:'ArrowRight',bubbles:true}));
  app.click('construct-btn');
  await actionDone(app,'Added vase');
  let call=app.calls.filter(call=>call.url==='/api/construct').at(-1);
  assert.equal(call.payload.request.expected_revision,'fixture-current-revision');
  assert.equal(call.payload.request.require_constraints,false);
  assert.equal(call.payload.request.operations[0].node.type,'revolve');
  assert.equal(call.payload.request.operations[0].node.profile.points[1][0],.75);
  assert.deepEqual(call.payload.request.operations[0].node.rotation,[90,0,0]);
  assert.deepEqual(app.scene().root.children[0],seeded.root.children[0]);
  assert.deepEqual(app.scene().assembly.parts[0],seeded.assembly.parts[0]);
  assert.equal(app.byId('node-path').textContent,'root.children[1]');
  change(app,'build-kind','sweep');
  app.byId('part-id').value='handle';
  app.byId('build-radius').value='.12';
  const yInput=app.byId('sketch-points').querySelector('[aria-label="Point 2 Y"]');
  yInput.value='.35';yInput.dispatchEvent(new app.window.Event('change',{bubbles:true}));
  app.click('construct-btn');await actionDone(app,'Added handle');
  call=app.calls.filter(call=>call.url==='/api/construct').at(-1);
  assert.equal(call.payload.request.operations[0].node.path[1][1],.35);
  assert.equal(call.payload.request.operations[0].node.radius,.12);
  assert.equal(call.payload.request.operations[0].node.closed,false);
  assert.equal(app.scene().assembly.parts.at(-1).path,'/root/children/2');
  app.click('undo-btn');
  assert.equal(app.scene().root.children.length,2);
  assert.equal(app.errors.length,0,app.errors.join('\n'));
});

test('construction errors are readable and atomic; finite input checks consume no undo', async t => {
  const app=await makeStudio(t),original=app.scene(),scene=namedScene();
  await app.apply(scene);
  app.controls.handlers['/api/construct']=()=>({ok:false,json:async()=>({error:{code:'stale_revision',message:'Fixture stale revision; inspect again.'}})});
  app.click('build-tab');app.byId('part-id').value='failed_part';app.click('construct-btn');
  await actionDone(app,'Fixture stale revision');
  assert.deepEqual(app.scene(),scene);
  assert.match(app.byId('error').textContent,/Fixture stale revision/);
  assert.equal(app.byId('construct-btn').disabled,false,'a rejected request recovers the form');
  const calls=app.calls.length;
  app.byId('build-height').value='';app.click('construct-btn');
  await pause(12);
  assert.equal(app.calls.length,calls);
  assert.deepEqual(app.scene(),scene);
  assert.match(app.byId('error').textContent,/Enter a number/);
  app.click('undo-btn');
  assert.deepEqual(app.scene(),original,'failure must not insert a history entry');
});

test('late construction results cannot replace a newer scene or an unapplied JSON draft', async t => {
  const app=await makeStudio(t);await app.apply(namedScene());
  let finish;
  app.controls.handlers['/api/construct']=payload=>new Promise(resolve=>{finish=()=>resolve(jsonResponse({applied:true,scene:{...payload.scene,marker:'old response'}}));});
  app.click('construct-btn');await waitFor(()=>finish,'construction pending');
  app.document.querySelector('[data-id="bloom"]').click();const newer=app.scene();
  finish();await actionDone(app,'late result was discarded');
  assert.deepEqual(app.scene(),newer);
  await app.apply(namedScene());finish=null;app.click('construct-btn');await waitFor(()=>finish,'second construction pending');
  const draft=JSON.stringify({...app.scene(),draft:'keep this'});
  app.byId('json-editor').value=draft;app.byId('json-editor').dispatchEvent(new app.window.Event('input',{bubbles:true}));
  finish();await pause(20);
  assert.equal(app.byId('json-editor').value,draft,'the unapplied editor contents are retained');
  assert.equal(app.byId('new-model-btn').disabled,false);
});

test('profile editing replaces only the selected inline profile and preserves named definitions', async t => {
  const app=await makeStudio(t),scene=namedScene();
  scene.profiles={outline:{points:[[.3,-1],[.8,-1],[.8,1],[.3,1]]}};
  scene.root.children[0]={type:'revolve',profile:'outline',material:0,rotation:[90,0,0]};
  await app.apply(scene);app.document.querySelectorAll('.tree-node')[1].click();app.click('edit-profile-btn');
  assert.equal(app.byId('build-panel').hidden,false);
  assert.equal(app.byId('edit-sketch-actions').hidden,false);
  const coordinate=app.byId('sketch-points').querySelector('[aria-label="Point 2 R"]');coordinate.value='1.1';coordinate.dispatchEvent(new app.window.Event('change',{bubbles:true}));
  app.controls.handlers['/api/edit']=payload=>{
    assert.equal(payload.request.expected_revision,'fixture-current-revision');
    assert.equal(payload.request.operations[0].path,'/root/children/0');
    const revised=clone(payload.scene);Object.assign(revised.root.children[0],payload.request.operations[0].values);return jsonResponse({applied:true,scene:revised});
  };
  app.click('apply-profile-btn');await actionDone(app,'Sketch updated');
  assert.equal(app.scene().root.children[0].profile.points[1][0],1.1);
  assert.deepEqual(app.scene().profiles,scene.profiles);
  assert.deepEqual(app.scene().root.children[0].rotation,[90,0,0]);
  app.click('undo-btn');assert.deepEqual(app.scene(),scene);
});

test('named duplication and feature/relationship forms preserve identity and call the construction API', async t => {
  const app=await makeStudio(t);await app.apply(namedScene());
  app.byId('duplicate-id').value='mount';app.click('construct-duplicate-btn');await actionDone(app,'Added mount');
  const duplicate=app.calls.filter(call=>call.url==='/api/construct').at(-1).payload.request.operations[0];
  assert.deepEqual(duplicate,{op:'duplicate_part',id:'mount',source_part:'base',delta:[1,0,0]});
  assert.deepEqual(app.scene().assembly.parts.map(part=>part.id),['base','mount']);
  app.click('check-tab');app.byId('feature-id').value='base_datum';app.click('feature-add-btn');await actionDone(app,'Design intent added');
  app.byId('feature-id').value='mount_face';app.byId('feature-part').value='mount';change(app,'feature-type','box_face');change(app,'feature-axis','z');change(app,'feature-side','1');
  app.byId('build-status').textContent='';app.click('feature-add-btn');await actionDone(app,'Design intent added');
  assert.deepEqual(app.scene().modeling.features[1],{id:'mount_face',part:'mount',type:'box_face',side:1,axis:'z'});
  app.byId('constraint-id').value='seat';app.byId('constraint-tolerance').value='.002';app.byId('build-status').textContent='';app.click('constraint-add-btn');await actionDone(app,'Design intent added');
  assert.deepEqual(app.scene().modeling.constraints[0],{id:'seat',a:'base_datum',b:'mount_face',type:'coincident',tolerance:.002});
});

test('feedback shows unknown coverage; rejected guarded repairs preserve the scene and successful repairs undo', async t => {
  const app=await makeStudio(t),scene=namedScene();await app.apply(scene);
  const candidate={finding:'modeling/seat',accepted:false,scope:'This point only; every check must pass.',request:{expected_revision:'feedback-revision',require_constraints:true,operations:[{op:'translate',part:'base',delta:[0,0,.25],space:'world'}]}};
  const feedback={status:'unknown',summary:{total:2,pass:0,fail:1,unknown:1},coverage:{named_parts:1,declared_checks:2,parts_without_direct_relationships:['base']},findings:[{id:'modeling/seat',status:'fail',message:'Anchors are separated.',constraint:{evidence:{translation_b_to_a:[0,0,.25]}}}],candidates:[candidate],limitations:['Only declared relationships.']};
  app.controls.handlers['/api/feedback']=()=>jsonResponse(feedback);
  app.click('feedback-btn');await waitFor(()=>app.byId('feedback-results').querySelector('.repair-btn'),'feedback candidate');
  assert.match(app.byId('feedback-results').textContent,/unknown/);
  assert.match(app.byId('feedback-results').textContent,/Whole-scene design proof: no/);
  assert.match(app.byId('feedback-results').textContent,/No direct relationship: base/);
  app.controls.handlers['/api/edit']=payload=>{
    assert.deepEqual(payload.request,candidate.request,'candidate revision and strict gate must be passed unchanged');
    return {ok:false,json:async()=>({error:{message:'Every declared constraint must pass.'}})};
  };
  app.byId('feedback-results').querySelector('.repair-btn').click();await actionDone(app,'Every declared constraint');assert.deepEqual(app.scene(),scene);
  app.controls.handlers['/api/edit']=payload=>{const revised=clone(payload.scene);revised.root.children[0].translate=[0,0,.25];return jsonResponse({applied:true,scene:revised});};
  app.byId('feedback-results').querySelector('.repair-btn').click();await actionDone(app,'Guarded repair applied');
  assert.deepEqual(app.scene().root.children[0].translate,[0,0,.25]);app.click('undo-btn');assert.deepEqual(app.scene(),scene);
});

test('surface picking passes the untouched frame and maps letterboxed image pixels; ambiguity keeps selection', async t => {
  const app=await makeStudio(t);await app.apply(namedScene());
  const frame={version:2,revision:'frame-revision',camera:{position:[4,3,2],target:[0,0,0],up:[0,0,1],fov_y_degrees:45,projection:'perspective'},width:256,height:192,backend:'mesh',mesh_resolution:64,mesh_sha256:'surface-hash',id:'frame-id'};
  app.controls.handlers['/api/diagnostics']=payload=>{assert.equal(payload.backend,'mesh');assert.equal(payload.mesh_resolution,64);return jsonResponse({frame,image:{mime_type:'image/png',data:'fixture'}});};
  app.controls.handlers['/api/pick']=payload=>{assert.deepEqual(payload.frame,frame);return jsonResponse({status:'hit',part_id:'base',path:'/root/children/0',triangle_index:7,surface_model:'sampled_native_mesh'});};
  change(app,'view-mode','parts');await waitFor(()=>app.byId('render-status').textContent==='Surface ready','diagnostic ready');
  const canvas=app.byId('preview');canvas.getBoundingClientRect=()=>({left:10,top:20,width:512,height:480});
  function clickPixel(clientX,clientY){canvas.dispatchEvent(new app.window.MouseEvent('pointerdown',{clientX,clientY,bubbles:true}));canvas.dispatchEvent(new app.window.MouseEvent('pointerup',{clientX,clientY,bubbles:true}));}
  clickPixel(266,260);await waitFor(()=>app.byId('pick-status').textContent.startsWith('Selected base'),'picked named part');
  const pick=app.calls.filter(call=>call.url==='/api/pick').at(-1);
  assert.deepEqual(pick.payload.pixel,[128,96]);assert.equal(app.byId('node-path').textContent,'root.children[0]');
  const count=app.calls.filter(call=>call.url==='/api/pick').length;
  clickPixel(266,30);await pause(12);assert.equal(app.calls.filter(call=>call.url==='/api/pick').length,count,'letterbox is outside the source image');
  app.controls.handlers['/api/pick']=()=>jsonResponse({status:'ambiguous',part_id:null,path:null});
  clickPixel(270,260);await waitFor(()=>app.byId('pick-status').textContent.startsWith('Ambiguous'),'ambiguous pick');
  assert.equal(app.byId('node-path').textContent,'root.children[0]');
  app.controls.handlers['/api/pick']=()=>jsonResponse({status:'background',part_id:null,path:null,reasons:[]});
  clickPixel(270,260);await waitFor(()=>app.byId('pick-status').textContent==='No surface at this pixel.','background pick');
  assert.equal(app.byId('node-path').textContent,'root.children[0]');
  app.controls.handlers['/api/pick']=()=>jsonResponse({status:'unknown',part_id:null,path:null,reasons:['undeclared_geometry']});
  clickPixel(270,260);await waitFor(()=>app.byId('pick-status').textContent.includes('undeclared geometry'),'unknown reason');
  assert.equal(app.byId('node-path').textContent,'root.children[0]');
  app.click('iso-btn');clickPixel(270,260);assert.equal(app.calls.filter(call=>call.url==='/api/pick').length,count+3,'camera change invalidates frame immediately');
});

test('glass material controls reject nonfinite/out-of-range values and retain clear preview scope', async t => {
  const app=await makeStudio(t);await app.apply(namedScene());app.document.querySelectorAll('.tree-node')[1].click();
  change(app,'material-transmission','.9');assert.equal(app.scene().materials[0].transmission,.9);
  change(app,'material-ior','1.52');assert.equal(app.scene().materials[0].ior,1.52);
  const before=app.scene();change(app,'material-ior','5');assert.deepEqual(app.scene(),before);assert.match(app.byId('error').textContent,/between 1 and 4/);
  change(app,'material-transmission','');assert.deepEqual(app.scene(),before);
  assert.match(app.byId('node-fields').textContent,/solid preview stays opaque/);
  assert.match(app.byId('node-fields').textContent,/Cycles final renders/);
});

test('emission defaults to zero, persists valid strength and rejects values outside the material contract', async t => {
  const app=await makeStudio(t);await app.apply(namedScene());app.document.querySelectorAll('.tree-node')[1].click();
  assert.equal(app.byId('material-emission').value,'0');
  change(app,'material-emission','12.5');assert.equal(app.scene().materials[0].emission,12.5);
  await pause(12);await app.idle();
  assert.equal(app.calls.filter(call=>call.url==='/api/render').at(-1).payload.scene.materials[0].emission,12.5);
  const before=app.scene();
  for(const value of ['101','-1']){
    change(app,'material-emission',value);assert.deepEqual(app.scene(),before);assert.match(app.byId('error').textContent,/between 0 and 100/);
  }
  change(app,'material-emission','');assert.deepEqual(app.scene(),before);
  app.click('undo-btn');assert.equal(app.scene().materials[0].emission,undefined,'rejected values consume no undo entries');
});

test('responsive styles keep construction and numeric controls reachable on narrow screens', () => {
  const css=fs.readFileSync(path.join(root,'studio/style.css'),'utf8');
  assert.match(css,/@media\(max-width:580px\)/);
  assert.match(css,/\.tool-panel\{overflow:visible;flex:initial;max-height:none/);
  assert.match(css,/\.topbar\{height:auto;min-height:65px;flex-wrap:wrap/);
  assert.match(css,/\.tool-panel input,\.tool-panel select\{font-size:16px/);
  assert.match(css,/\[hidden\]\{display:none!important\}/);
  for(const id of ['build-tab','check-tab','json-tab'])assert.match(html,new RegExp('id="'+id+'"[^>]+aria-controls='));
});

test('late diagnostic and pick replies cannot replace a new view or a newer selection', async t => {
  const app=await makeStudio(t);await app.apply(namedScene());
  const frame={version:2,revision:'surface',camera:{},width:256,height:192,backend:'mesh',mesh_resolution:64,mesh_sha256:'mesh',id:'frame'};
  let diagnosticFinish;
  app.controls.handlers['/api/diagnostics']=()=>new Promise(resolve=>{diagnosticFinish=()=>resolve(jsonResponse({frame,image:{mime_type:'image/png',data:'old-surface'}}));});
  change(app,'view-mode','parts');await waitFor(()=>diagnosticFinish,'diagnostic in flight');
  const drawCount=app.draws.length;change(app,'view-mode','solid');diagnosticFinish();await app.idle();
  assert.equal(app.draws.length,drawCount+1,'only the newer solid image is drawn');
  assert.ok(!app.draws.some(src=>src.includes('old-surface')));
  app.controls.handlers['/api/diagnostics']=()=>jsonResponse({frame,image:{mime_type:'image/png',data:'new-surface'}});
  change(app,'view-mode','parts');await waitFor(()=>app.byId('render-status').textContent==='Surface ready','fresh diagnostic');
  let pickFinish;
  app.controls.handlers['/api/pick']=()=>new Promise(resolve=>{pickFinish=()=>resolve(jsonResponse({status:'hit',part_id:'base',path:'/root/children/0',triangle_index:1}));});
  const canvas=app.byId('preview');canvas.getBoundingClientRect=()=>({left:0,top:0,width:256,height:192});
  canvas.dispatchEvent(new app.window.MouseEvent('pointerdown',{clientX:128,clientY:96,bubbles:true}));canvas.dispatchEvent(new app.window.MouseEvent('pointerup',{clientX:128,clientY:96,bubbles:true}));
  await waitFor(()=>pickFinish,'pick in flight');app.document.querySelectorAll('.tree-node')[0].click();pickFinish();await pause(12);
  assert.equal(app.byId('node-path').textContent,'root','an explicit tree selection wins over a delayed pick');
  app.byId('inspect-tab').dispatchEvent(new app.window.KeyboardEvent('keydown',{key:'ArrowRight',bubbles:true}));
  assert.equal(app.byId('build-panel').hidden,false);assert.equal(app.document.activeElement.id,'build-tab');
});

test('Inspect explains an ancestor material override without editing a different shared material', async t => {
  const app=await makeStudio(t),scene=namedScene();scene.root.material=1;
  await app.apply(scene);app.document.querySelectorAll('.tree-node')[1].click();
  assert.match(app.byId('node-fields').textContent,/\/root overrides this node’s visible surface/);
  const before=clone(app.scene().materials[1]);
  change(app,'material-emission','4');
  assert.equal(app.scene().materials[0].emission,4);
  assert.deepEqual(app.scene().materials[1],before,'local material controls must not silently target an ancestor');
  app.click('material-ancestor-btn');
  assert.equal(app.byId('node-path').textContent,'root');
  assert.equal(app.byId('material-ancestor-btn'),null);
});
