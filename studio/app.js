'use strict';
const $ = id => document.getElementById(id);
const clone = x => JSON.parse(JSON.stringify(x));
const state = {scene:null,presets:[],selected:[],history:[],camera:{yaw:.65,pitch:.35,zoom:1},running:false,queued:false,refined:false,drag:null,lastURL:null,epoch:0,viewVersion:0,draftVersion:0,actionBusy:false,frame:null,feedback:null,profileTarget:null,selectionVersion:0,pickVersion:0};
const labels = {transform:'Transform',sphere:'Sphere',rounded_box:'Rounded box',box:'Box',cylinder:'Cylinder',torus:'Torus',ellipsoid:'Ellipsoid',cone:'Cone',plane:'Plane',union:'Union',smooth_union:'Smooth union',difference:'Difference',intersection:'Intersection',array:'Array',instance:'Instance',extrude:'Extrude',revolve:'Revolve',sweep:'Sweep'};
const symbols = {sphere:'○',rounded_box:'▢',box:'□',cylinder:'◫',torus:'◎',union:'∪',smooth_union:'∪',difference:'−',intersection:'∩',array:'▦',instance:'↗'};

function message(text){$('toast').textContent=text;$('toast').hidden=false;clearTimeout(message.timer);message.timer=setTimeout(()=>$('toast').hidden=true,3000);}
function error(text){$('error').textContent=text;$('error').hidden=!text;}
function nodeAt(path=state.selected){let node=state.scene.root;for(const key of path)node=node[key];return node;}
function replaceAt(path,node){if(!path.length){state.scene.root=node;return;}let parent=state.scene.root;for(const key of path.slice(0,-1))parent=parent[key];parent[path[path.length-1]]=node;}
function normaliseDocument(scene){if(scene.materials===undefined)scene.materials=[{name:'Ivory',color:[.76,.8,.78]}];return scene;}
function remember(){state.history.push(clone(state.scene));if(state.history.length>30)state.history.shift();}
function refresh(){state.epoch++;state.feedback=null;state.surfacePick=null;state.profileTarget=null;$('edit-sketch-actions').hidden=true;$('json-editor').value=JSON.stringify(state.scene,null,2);$('feedback-results').replaceChildren(note('Scene changed. Run a review for the current geometry.'));drawTree();drawInspector();syncConstruction();requestRender();}
function mutate(fn){remember();try{fn();error('');refresh();}catch(e){state.scene=state.history.pop();error(e.message);}}
function mutateStructure(fn){if(['assembly','modeling','access'].some(key=>Object.prototype.hasOwnProperty.call(state.scene,key))){error('This scene has part or relationship references. Use the construction tool, or update the geometry and its references together in Scene JSON. Local add, duplicate, remove and Boolean changes are unavailable for this scene.');drawInspector();return;}mutate(fn);}

async function api(path,data){const response=await fetch(path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)});if(!response.ok){let info;try{info=await response.json();}catch(_){info={error:'The local server could not complete the request.'};}const problem=info.error;throw Error(typeof problem==='string'?problem:problem?.message||info.message||'Request failed');}return response;}
async function apiJSON(path,data){return (await api(path,data)).json();}
function pointerFor(path){return '/root'+path.map(key=>'/'+String(key).replace(/~/g,'~0').replace(/\//g,'~1')).join('');}
function pathFor(pointer){if(typeof pointer!=='string'||!(pointer==='/root'||pointer.startsWith('/root/')))throw Error('The picked part has no editable root path.');return pointer.split('/').slice(2).map(key=>/^\d+$/.test(key)?Number(key):key.replace(/~1/g,'/').replace(/~0/g,'~'));}
function selectNode(path){state.selected=path;state.selectionVersion++;drawTree();drawInspector();}
function ancestorMaterial(){let node=state.scene.root,path=[];for(const key of state.selected){if(node?.type&&Object.prototype.hasOwnProperty.call(node,'material'))return {path:[...path],material:node.material};node=node[key];path.push(key);}return null;}

function drawPresets(){$('preset-count').textContent=String(state.presets.length).padStart(2,'0');const host=$('presets');host.replaceChildren();const icons=['◉','◌','◎','▦'];state.presets.forEach((preset,i)=>{const button=document.createElement('button');button.className='preset'+(i===0?' active':'');button.dataset.id=preset.id;const icon=document.createElement('span');icon.className='preset-icon';icon.textContent=icons[i%icons.length];const text=document.createElement('span');const title=document.createElement('b');title.textContent=preset.title;const sub=document.createElement('small');sub.textContent=['BOOLEAN OPERATIONS','SMOOTH BLENDS','MATERIAL + TRANSFORM','REPEAT + INTERSECT'][i]||'CONSTRUCTION STUDY';text.append(title,sub);button.append(icon,text);button.onclick=()=>loadPreset(preset);host.append(button);});}
function loadPreset(preset){if(state.scene)remember();state.scene=clone(preset.scene);state.selected=[];state.camera={yaw:.65,pitch:.35,zoom:.82};$('project-name').textContent=preset.title;$('view-title').textContent=preset.title;$('view-subtitle').textContent=preset.subtitle;document.querySelectorAll('.preset').forEach(b=>b.classList.toggle('active',b.dataset.id===preset.id));error('');refresh();}

function drawTree(){const host=$('tree');host.replaceChildren();let count=0;function visit(node,path,depth){const button=document.createElement('button');button.className='tree-node'+(JSON.stringify(path)===JSON.stringify(state.selected)?' selected':'');button.style.paddingLeft=(7+depth*12)+'px';const icon=document.createElement('span');icon.textContent=symbols[node.type]||'◇';const label=document.createElement('div');const part=(state.scene.assembly?.parts||[]).find(p=>p.path===pointerFor(path));label.textContent=part?part.id+' · '+(labels[node.type]||node.type):(labels[node.type]||node.type);const num=document.createElement('small');num.textContent=String(++count).padStart(2,'0');button.append(icon,label,num);button.onclick=()=>selectNode(path);host.append(button);(node.children||[]).forEach((child,i)=>visit(child,[...path,'children',i],depth+1));if(node.child)visit(node.child,[...path,'child'],depth+1);}visit(state.scene.root,[],0);$('undo-btn').disabled=!state.history.length;}

function fieldGroup(title){const group=document.createElement('div');group.className='field-group';const label=document.createElement('label');label.textContent=title;group.append(label);$('node-fields').append(group);return group;}
function numericInput(value,onchange,step='.1'){const input=document.createElement('input');input.type='number';input.step=step;input.value=value;input.onchange=()=>{if(input.value.trim()===''){error('Enter a number before applying this field.');input.value=String(value);return;}const number=Number(input.value);if(!Number.isFinite(number)){error('Use a finite number.');return;}onchange(number);};return input;}
function vectorField(node,key,title,defaults,axis=['X','Y','Z']){const group=fieldGroup(title);const row=document.createElement('div');row.className='vector-fields';const values=node[key]||defaults;for(let i=0;i<3;i++){const column=document.createElement('div');const label=document.createElement('label');label.textContent=axis[i];const input=numericInput(values[i],value=>mutate(()=>{const n=nodeAt();n[key]=clone(n[key]||defaults);n[key][i]=value;}));column.append(label,input);row.append(column);}group.append(row);}
function drawInspector(){let node;try{node=nodeAt();}catch(_){state.selected=[];node=nodeAt();}$('node-title').textContent=labels[node.type]||node.type;$('node-path').textContent='root'+state.selected.map(v=>typeof v==='number'?'['+v+']':'.'+v).join('');$('node-fields').replaceChildren();
  if(['union','smooth_union','difference','intersection'].includes(node.type)){const group=fieldGroup('Operation');const select=document.createElement('select');for(const value of ['union','smooth_union','difference','intersection']){const option=document.createElement('option');option.value=value;option.textContent=labels[value];option.selected=node.type===value;select.append(option);}select.onchange=()=>mutateStructure(()=>{const n=nodeAt();n.type=select.value;if(n.type==='smooth_union'&&n.radius===undefined)n.radius=.3;});group.append(select);}
  vectorField(node,node.translate?'translate':'center','Position',[0,0,0]);
  const scalarNames={radius:'Radius',height:'Height',major_radius:'Major radius',minor_radius:'Tube radius',radius_bottom:'Bottom radius',radius_top:'Top radius',offset:'Plane offset'};
  Object.keys(scalarNames).forEach(key=>{if(typeof node[key]==='number'){const group=fieldGroup(scalarNames[key]);const row=document.createElement('div');row.className='scalar-field';row.append(numericInput(node[key],value=>mutate(()=>{nodeAt()[key]=value;})));const suffix=document.createElement('small');suffix.textContent='SCENE UNITS';row.append(suffix);group.append(row);}});
  for(const [key,title,defaults] of [['size','Dimensions',[1,1,1]],['radii','Ellipsoid radii',[1,1,1]],['count','Instance count',[1,1,1]],['step','Instance spacing',[2,2,2]]])if(node[key])vectorField(node,key,title,defaults);
  vectorField(node,'rotation','Rotation · degrees',[0,0,0]);
  const group=fieldGroup('Surface material');const select=document.createElement('select');(state.scene.materials||[]).forEach((material,i)=>{const option=document.createElement('option');option.value=i;option.textContent=material.name||'Material '+(i+1);option.selected=(node.material||0)===i;select.append(option);});select.onchange=()=>mutate(()=>{nodeAt().material=Number(select.value);});group.append(select);
  const override=ancestorMaterial();if(override){const name=state.scene.materials?.[override.material]?.name||'Material '+(override.material+1);group.append(note(pointerFor(override.path)+' overrides this node’s visible surface with '+name+'. These fields still edit this node’s local material.'));const button=document.createElement('button');button.id='material-ancestor-btn';button.className='outlined full-width';button.textContent='Inspect material override';button.onclick=()=>selectNode(override.path);group.append(button);}
  const material=(state.scene.materials||[])[node.material||0];if(material){const row=document.createElement('div');row.className='field-row';row.style.marginTop='10px';const input=document.createElement('input');input.type='color';input.value='#'+(material.color||[.76,.8,.78]).map(n=>Math.round(Math.max(0,Math.min(1,n))*255).toString(16).padStart(2,'0')).join('');input.onchange=()=>mutate(()=>{state.scene.materials[nodeAt().material||0].color=input.value.match(/[0-9a-f]{2}/gi).map(n=>parseInt(n,16)/255);});const label=document.createElement('span');label.textContent='Edit shared material color';label.style.cssText='font-size:9px;color:#75948b';row.append(input,label);group.append(row);}
  if(material){const materialGroup=fieldGroup('Shared material response');for(const [key,title,fallback,min,max,step] of [['metallic','Metallic',0,0,1,.05],['roughness','Roughness',.32,0,1,.05],['transmission','Glass transmission',0,0,1,.05],['ior','Index of refraction',1.5,1,4,.01],['emission','Emission strength',0,0,100,.1]]){const row=document.createElement('label');row.className='material-field';row.textContent=title;const input=numericInput(material[key]??fallback,value=>{if(value<min||value>max){error(`${title} must be between ${min} and ${max}.`);drawInspector();return;}mutate(()=>{state.scene.materials[nodeAt().material||0][key]=value;});},String(step));input.min=min;input.max=max;input.id='material-'+key;input.setAttribute('aria-label',title);row.append(input);materialGroup.append(row);}materialGroup.append(note('These controls edit the shared material. The solid preview stays opaque with fixed shading. Cycles final renders use roughness, metallic, emission, transmission and refraction.'));}
  if(['extrude','revolve','sweep'].includes(node.type)){const editGroup=fieldGroup(node.type==='sweep'?'Path construction':'Profile construction');const edit=document.createElement('button');edit.className='outlined full-width';edit.id='edit-profile-btn';edit.textContent=node.type==='sweep'?'Edit path visually':'Edit profile visually';edit.onclick=()=>loadSelectedSketch();editGroup.append(edit,note(node.type==='sweep'?'Round section with rounded joins and ends.':'A closed polygon with straight edges; increase points to shape a curve.'));}
  if(state.surfacePick?.path===pointerFor(state.selected)){const hit=state.surfacePick,group=fieldGroup('Sampled surface hit');const format=vector=>Array.isArray(vector)?vector.map(value=>Number(value.toPrecision(5))).join(', '):'unavailable';group.append(note('World point: '+format(hit.point)),note('World normal: '+format(hit.normal)),note('Ray depth: '+(Number.isFinite(hit.depth)?Number(hit.depth.toPrecision(5)):'unavailable')+' scene units'),note('Triangle '+hit.triangle_index+' from the saved mesh frame. This is sampled geometry, not a refracted glass ray.'));}
  $('delete-btn').disabled=state.selected.length===0;$('duplicate-btn').disabled=false;
}

let renderTimer;
function requestRender(refined=false){
  state.viewVersion++;state.frame=null;state.queued=true;state.refined=refined;
  $('pick-status').textContent=$('view-mode').value==='solid'?'Choose a surface view to select a named part.':'Refreshing surface… picking waits for the matching frame.';
  clearTimeout(renderTimer);renderTimer=setTimeout(runRender,refined?0:90);
}
async function runRender(){
  if(state.running||!state.queued||!state.scene)return;
  state.queued=false;state.running=true;
  const refined=state.refined,snapshot=clone(state.scene),camera={...state.camera};
  const epoch=state.epoch,viewVersion=state.viewVersion,mode=$('view-mode').value;
  const current=()=>epoch===state.epoch&&viewVersion===state.viewVersion;
  const diagnostic=mode!=='solid',width=diagnostic?256:refined?640:320,height=diagnostic?192:refined?480:240;
  $('busy').hidden=false;$('render-status').textContent=diagnostic?'Sampling surface':refined?'Refining on CPU':'Tracing on CPU';
  let url=null;
  try{
    let response,result,imageSource;
    if(diagnostic){
      result=await apiJSON('/api/diagnostics',{scene:snapshot,camera,width,height,channel:mode,backend:'mesh',mesh_resolution:Number($('mesh-resolution').value)});
      if(!current())return;
      if(!result.image?.data||!result.frame)throw Error('The diagnostic response did not include an image and frame.');
      imageSource='data:'+result.image.mime_type+';base64,'+result.image.data;
    }else{
      response=await api('/api/render',{scene:snapshot,camera,width,height,refined});
      const blob=await response.blob();if(!current())return;
      url=URL.createObjectURL(blob);imageSource=url;
    }
    const image=new Image();await new Promise((resolve,reject)=>{image.onload=resolve;image.onerror=()=>reject(Error('The rendered image could not be decoded.'));image.src=imageSource;});
    if(!current()){if(url)URL.revokeObjectURL(url);return;}
    const canvas=$('preview');canvas.width=width;canvas.height=height;canvas.getContext('2d',{alpha:false}).drawImage(image,0,0);
    if(state.lastURL)URL.revokeObjectURL(state.lastURL);state.lastURL=url;
    $('render-status').textContent=diagnostic?'Surface ready':'Preview ready';
    if(diagnostic){
      state.frame={frame:clone(result.frame),epoch,viewVersion};
      $('render-details').textContent=`${width} × ${height} · sampled native mesh · longest-axis grid ${result.frame.mesh_resolution}`;
      $('pick-status').textContent='Click a visible named part. Boundaries may be ambiguous.';
    }else{
      const ms=Number(response.headers.get('X-Render-Ms'));$('render-details').textContent=`${width} × ${height} · ${(ms/1000).toFixed(2)} s · CPU only`;
    }
    error('');
  }catch(e){if(current()){error(e.message);$('render-status').textContent='Check scene';}}
  finally{state.running=false;$('busy').hidden=true;if(state.queued)runRender();}
}

function download(contents,name,type){const url=URL.createObjectURL(new Blob([contents],{type}));const link=document.createElement('a');link.href=url;link.download=name;document.body.append(link);link.click();link.remove();setTimeout(()=>URL.revokeObjectURL(url),1000);}
async function applyJSON(){const source=$('json-editor').value,epoch=state.epoch,draftVersion=state.draftVersion;try{const candidate=JSON.parse(source);await api('/api/validate',{scene:candidate});if(epoch!==state.epoch||draftVersion!==state.draftVersion||source!==$('json-editor').value){message('Scene changed while validating. Apply the current JSON again.');return;}remember();state.scene=normaliseDocument(candidate);state.selected=[];error('');refresh();message('Scene updated');}catch(e){if(epoch===state.epoch)error(e.message);}}
function chooseTab(tab){if(typeof tab==='boolean')tab=tab?'json':'inspect';for(const [key,panel] of [['inspect','inspector'],['build','build-panel'],['check','check-panel'],['json','json-panel']]){$(panel).hidden=key!==tab;$(key+'-tab').classList.toggle('active',key===tab);$(key+'-tab').setAttribute('aria-selected',String(key===tab));}}

$('inspect-tab').onclick=()=>chooseTab('inspect');$('json-tab').onclick=()=>chooseTab('json');$('build-tab').onclick=()=>chooseTab('build');$('check-tab').onclick=()=>chooseTab('check');$('apply-btn').onclick=applyJSON;
$('json-editor').addEventListener('input',()=>state.draftVersion++);
$('format-btn').onclick=()=>{try{$('json-editor').value=JSON.stringify(JSON.parse($('json-editor').value),null,2);}catch(e){error(e.message);}};
$('save-btn').onclick=()=>{download(JSON.stringify(state.scene,null,2)+'\n','tide-forge-scene.json','application/json');message('Scene JSON downloaded');};
$('open-btn').onclick=()=>$('open-file').click();$('open-file').onchange=async event=>{const file=event.target.files[0];if(!file)return;if(file.size>512*1024){error('Scene files must be smaller than 512 KB.');return;}const epoch=state.epoch,draftVersion=state.draftVersion;try{const candidate=JSON.parse(await file.text());await api('/api/validate',{scene:candidate});if(epoch!==state.epoch||draftVersion!==state.draftVersion){message('Scene changed while opening the file. Open it again to replace the current model.');return;}remember();state.scene=normaliseDocument(candidate);state.selected=[];$('project-name').textContent=file.name.replace(/\.json$/i,'');$('view-title').textContent='Your scene';$('view-subtitle').textContent='An editable recipe for a solid.';document.querySelectorAll('.preset').forEach(b=>b.classList.remove('active'));error('');refresh();message('Scene loaded');}catch(e){if(epoch===state.epoch)error(e.message);}finally{event.target.value='';}};
$('export-btn').onclick=async()=>{const button=$('export-btn');button.disabled=true;const old=button.textContent;button.textContent='Meshing on CPU…';try{const response=await api('/api/export',{scene:state.scene,resolution:112});download(await response.text(),'tide-forge.obj','text/plain');message('OBJ mesh downloaded');}catch(e){error(e.message);}finally{button.disabled=false;button.textContent=old;}};
$('render-btn').onclick=()=>requestRender(false);$('refine-btn').onclick=()=>requestRender(true);
$('front-btn').onclick=()=>{state.camera.yaw=0;state.camera.pitch=0;requestRender();};$('iso-btn').onclick=()=>{state.camera.yaw=Math.PI/4;state.camera.pitch=.615;requestRender();};$('reset-btn').onclick=()=>{state.camera={yaw:.65,pitch:.35,zoom:.82};requestRender();};
$('undo-btn').onclick=()=>{if(state.history.length){state.scene=state.history.pop();state.selected=[];refresh();message('Last scene edit undone');}};
$('add-btn').onclick=()=>mutateStructure(()=>{const type=$('shape-picker').value;const shape={type,material:Math.min(1,(state.scene.materials?.length||1)-1),center:[0,0,0]};if(type==='sphere')shape.radius=1.1;if(type==='rounded_box'){shape.size=[2,2,2];shape.radius=.2;}if(type==='torus'){shape.major_radius=1.5;shape.minor_radius=.3;}if(type==='cylinder'){shape.radius=1;shape.height=2;}if(state.scene.root.type==='union'){state.scene.root.children.push(shape);state.selected=['children',state.scene.root.children.length-1];}else{state.scene.root={type:'union',children:[state.scene.root,shape]};state.selected=['children',1];}});
$('duplicate-btn').onclick=()=>mutateStructure(()=>{const path=[...state.selected];const original=nodeAt();const copy=clone(original);const key=copy.translate?'translate':'center';copy[key]=clone(copy[key]||[0,0,0]);copy[key][0]+=1.2;const last=path[path.length-1];if(typeof last==='number'){const parent=nodeAt(path.slice(0,-2));parent.children.splice(last+1,0,copy);state.selected=[...path.slice(0,-1),last+1];}else{replaceAt(path,{type:'union',children:[original,copy]});state.selected=[...path,'children',1];}});
$('delete-btn').onclick=()=>{if(!state.selected.length)return;mutateStructure(()=>{const path=state.selected;const last=path[path.length-1];if(typeof last==='number'){let parent=state.scene.root;for(const key of path.slice(0,-2))parent=parent[key];if(parent.children.length<=1)throw Error('Keep at least one solid in the scene.');parent.children.splice(last,1);if(parent.children.length===1){const remaining=parent.children[0];const attributes={};for(const key of ['center','translate','rotation','scale','material'])if(parent[key]!==undefined)attributes[key]=clone(parent[key]);replaceAt(path.slice(0,-2),Object.keys(attributes).length?{type:'transform',child:remaining,...attributes}:remaining);}}else throw Error('This child belongs to an array; remove the array node instead.');state.selected=[];});};

const canvas=$('preview');
canvas.addEventListener('pointerdown',event=>{state.drag={x:event.clientX,y:event.clientY,startX:event.clientX,startY:event.clientY,moved:false};canvas.setPointerCapture?.(event.pointerId);});
canvas.addEventListener('pointermove',event=>{
  const drag=state.drag;if(!drag)return;
  if(!drag.moved&&Math.hypot(event.clientX-drag.startX,event.clientY-drag.startY)<4)return;
  state.camera.yaw-=(event.clientX-drag.x)*.009;state.camera.pitch=Math.max(-1.35,Math.min(1.35,state.camera.pitch+(event.clientY-drag.y)*.007));
  drag.x=event.clientX;drag.y=event.clientY;drag.moved=true;requestRender();
});
canvas.addEventListener('pointerup',event=>{const drag=state.drag;state.drag=null;if(drag?.moved)requestRender();else if(drag)pickAt(event);});
canvas.addEventListener('pointercancel',()=>state.drag=null);
canvas.addEventListener('wheel',event=>{event.preventDefault();state.camera.zoom=Math.max(.35,Math.min(4,state.camera.zoom*Math.exp(event.deltaY*.001)));requestRender();},{passive:false});
document.addEventListener('keydown',event=>{if((event.ctrlKey||event.metaKey)&&event.key.toLowerCase()==='s'){event.preventDefault();$('save-btn').click();}if((event.ctrlKey||event.metaKey)&&event.key==='Enter'){event.preventDefault();applyJSON();}});

(async()=>{try{const response=await fetch('/api/presets');if(!response.ok)throw Error('Start the local server with: python serve.py');state.presets=await response.json();drawPresets();loadPreset(state.presets[0]);}catch(e){error(e.message);$('busy').hidden=true;$('render-status').textContent='Local server unavailable';}})();

// Construction drafts are separate from the applied scene. Only validated API
// responses enter history; a failed or late transaction leaves the model alone.
function note(text){const p=document.createElement('p');p.className='form-help';p.textContent=text;return p;}
function numberValue(input,label,min=-Infinity,max=Infinity){
  if(!input||input.value.trim()==='')throw Error('Enter a number for '+label+'.');
  const value=Number(input.value);if(!Number.isFinite(value)||value<min||value>max)throw Error(label+' must be a finite number'+(Number.isFinite(min)?' ≥ '+min:'')+(Number.isFinite(max)?' and ≤ '+max:'')+'.');return value;
}
function identifier(id,label){const value=$(id).value.trim();if(!value)throw Error('Enter '+label+'.');return value;}
function makeVector(host,values,axis=['X','Y','Z']){
  host.replaceChildren();values.forEach((value,i)=>{const cell=document.createElement('label');cell.textContent=axis[i];const input=document.createElement('input');input.type='number';input.step='.1';input.value=value;input.setAttribute('aria-label',host.id+' '+axis[i]);cell.append(input);host.append(cell);});
}
function readVector(id){return [...$(id).querySelectorAll('input')].map((input,i)=>numberValue(input,id+' '+['X','Y','Z'][i]));}
function options(id,items){const select=$(id),previous=select.value;select.replaceChildren();for(const [value,label] of items){const option=document.createElement('option');option.value=value;option.textContent=label;select.append(option);}if(items.some(([value])=>String(value)===previous))select.value=previous;}
function syncConstruction(){
  if(!state.scene)return;
  const parts=state.scene.assembly?.parts||[],features=state.scene.modeling?.features||[];
  options('build-material',(state.scene.materials||[]).map((m,i)=>[i,m.name||'Material '+(i+1)]));
  for(const id of ['duplicate-source','feature-part'])options(id,parts.map(p=>[p.id,p.id]));
  for(const id of ['constraint-a','constraint-b'])options(id,features.map(f=>[f.id,f.id]));
  if(features.length>1&&$('constraint-a').value===$('constraint-b').value)$('constraint-b').value=features[1].id;
  const appendable=state.scene.root.type==='union'&&!parts.some(p=>p.path==='/root');
  $('construction-context').textContent=appendable?'Additions append to this root union. Existing part paths keep their identity.':'This scene cannot receive named additions directly. Start a new model below, or author a root union and its part paths in JSON.';
  $('construct-btn').disabled=state.actionBusy||!appendable;
  $('construct-duplicate-btn').disabled=state.actionBusy||!appendable||!parts.length;
  $('feature-add-btn').disabled=state.actionBusy||!parts.length;
  $('constraint-add-btn').disabled=state.actionBusy||features.length<2;
  $('expand-bounds-btn').disabled=state.actionBusy||!parts.length;
  $('point-count').textContent=sketch.points.length+' points';
}
function actionContext(){return {epoch:state.epoch,draftVersion:state.draftVersion,json:$('json-editor').value,scene:clone(state.scene)};}
function actionCurrent(context){return context.epoch===state.epoch&&context.draftVersion===state.draftVersion&&context.json===$('json-editor').value;}
function ensureCurrent(context){if(!actionCurrent(context))throw Error('Scene or JSON draft changed while this action was running. The late result was discarded; run the action again.');}
async function runAction(label,work){
  if(state.actionBusy){message('Wait for the current model action to finish.');return;}
  if($('json-editor').value!==JSON.stringify(state.scene,null,2)){error('Apply your Scene JSON draft before constructing or reviewing the model.');return;}
  const context=actionContext();state.actionBusy=true;error('');$('build-status').textContent=label+'…';
  for(const id of ['new-model-btn','apply-profile-btn','feedback-btn'])$(id).disabled=true;syncConstruction();
  try{await work(context);}
  catch(e){error(e.message);$('build-status').textContent=e.message;}
  finally{state.actionBusy=false;for(const id of ['new-model-btn','apply-profile-btn','feedback-btn'])$(id).disabled=false;syncConstruction();}
}
function acceptScene(context,scene,selection,label){
  ensureCurrent(context);if(!scene?.root)throw Error('The server did not return an applied scene.');remember();state.scene=normaliseDocument(clone(scene));state.selected=selection||[];refresh();$('build-status').textContent=label;message(label);
}
async function construct(request,id){
  const requireConstraints=$('construction-gate').checked;
  await runAction('Constructing',async context=>{
    const inspection=await apiJSON('/api/inspect',{scene:context.scene});ensureCurrent(context);
    const result=await apiJSON('/api/construct',{scene:context.scene,request:{...request,expected_revision:inspection.revision,require_constraints:requireConstraints}});ensureCurrent(context);
    if(result.applied!==true)throw Error('Construction did not apply a scene.');
    const part=id?result.scene.assembly?.parts?.find(part=>part.id===id):null;
    acceptScene(context,result.scene,part?pathFor(part.path):state.selected,id?'Added '+id:'Design intent added');
  });
}

const sketch={kind:'extrude',points:[],selected:0,view:null,drag:null};
const sketchSeeds={
  extrude:[[-1,-1],[1,-1],[1,-.5],[-.5,-.5],[-.5,1],[-1,1]],
  revolve:[[0,-1],[.7,-1],[1,-.2],[.65,.8],[.65,1],[.5,1],[.5,.8],[.8,-.2],[.55,-.8],[0,-.8]],
  sweep:[[-.8,0,-.6],[-.8,0,.4],[-.6,0,.7],[.6,0,.7],[.8,0,.4],[.8,0,-.6]],
};
function projected(point){return sketch.kind==='sweep'?[point[0],point[2]]:point;}
function sketchCoordinates(point){return sketch.kind==='sweep'?['X','Y','Z']:sketch.kind==='revolve'?['R','Y']:['X','Z'];}
function svgElement(tag,attributes={}){const element=document.createElementNS('http://www.w3.org/2000/svg',tag);for(const [key,value] of Object.entries(attributes))element.setAttribute(key,String(value));return element;}
function fitSketch(){
  const points=sketch.points.map(projected),xs=points.map(p=>p[0]),ys=points.map(p=>p[1]);
  const minX=Math.min(0,...xs),maxX=Math.max(0,...xs),minY=Math.min(0,...ys),maxY=Math.max(0,...ys);
  const scale=Math.min(232/Math.max(maxX-minX,.4),152/Math.max(maxY-minY,.4));
  sketch.view={x:(minX+maxX)/2,y:(minY+maxY)/2,scale};drawSketch();
}
function screenPoint(point){const [x,y]=projected(point),view=sketch.view;return [140+(x-view.x)*view.scale,100-(y-view.y)*view.scale];}
function drawSketch(){
  const svg=$('sketch');svg.replaceChildren();if(!sketch.view||!sketch.points.length)return;
  const v=sketch.view,step=10**Math.floor(Math.log10(40/v.scale));
  for(let x=Math.ceil((v.x-140/v.scale)/step)*step;x<v.x+140/v.scale;x+=step){const sx=140+(x-v.x)*v.scale;svg.append(svgElement('line',{x1:sx,y1:0,x2:sx,y2:200,class:Math.abs(x)<step*.001?'sketch-axis':'sketch-grid'}));}
  for(let y=Math.ceil((v.y-100/v.scale)/step)*step;y<v.y+100/v.scale;y+=step){const sy=100-(y-v.y)*v.scale;svg.append(svgElement('line',{x1:0,y1:sy,x2:280,y2:sy,class:Math.abs(y)<step*.001?'sketch-axis':'sketch-grid'}));}
  const closed=sketch.kind!=='sweep'||$('sweep-closed')?.checked;
  svg.append(svgElement('path',{d:sketch.points.map((p,i)=>(i?'L':'M')+screenPoint(p).join(' ')).join(' ')+(closed?' Z':''),class:sketch.kind==='sweep'?'sketch-path':'sketch-profile'}));
  sketch.points.forEach((point,i)=>{
    const [cx,cy]=screenPoint(point);const circle=svgElement('circle',{cx,cy,r:i===sketch.selected?6:4.5,tabindex:0,role:'button','aria-label':'Point '+(i+1)+': '+point.join(', '),'data-point':i,class:'sketch-point'+(i===sketch.selected?' selected':'')});
    circle.addEventListener('keydown',event=>{
      const delta=event.shiftKey ? .5 : .05;let move=null;if(event.key==='ArrowRight')move=[delta,0];if(event.key==='ArrowLeft')move=[-delta,0];if(event.key==='ArrowUp')move=[0,delta];if(event.key==='ArrowDown')move=[0,-delta];
      if(move){event.preventDefault();sketch.selected=i;updateSketchPoint(i,projected(point)[0]+move[0],projected(point)[1]+move[1]);drawSketch();drawPointRows();svg.querySelector('[data-point="'+i+'"]')?.focus();}
      if(event.key==='Enter'||event.key===' '){event.preventDefault();sketch.selected=i;drawSketch();drawPointRows();svg.querySelector('[data-point="'+i+'"]')?.focus();}
    });svg.append(circle);
    const text=svgElement('text',{x:cx+8,y:cy-7,class:'sketch-index'});text.textContent=i+1;svg.append(text);
  });
  $('point-count').textContent=sketch.points.length+' points';$('point-remove').disabled=sketch.points.length<=(sketch.kind==='sweep'?($('sweep-closed')?.checked?3:2):3);
}
function updateSketchPoint(index,x,y){
  if(!Number.isFinite(x)||!Number.isFinite(y))return;
  x=Math.round(x*1e5)/1e5;y=Math.round(y*1e5)/1e5;
  if(sketch.kind==='revolve')x=Math.max(0,x);
  sketch.points[index][0]=x;sketch.points[index][sketch.kind==='sweep'?2:1]=y;
}
function drawPointRows(){
  const host=$('sketch-points');host.replaceChildren();
  sketch.points.forEach((point,i)=>{
    const row=document.createElement('div');row.className='point-row'+(i===sketch.selected?' selected':'');const button=document.createElement('button');button.type='button';button.textContent=i+1;button.title='Select point '+(i+1);button.onclick=()=>{sketch.selected=i;drawSketch();drawPointRows();};row.append(button);
    sketchCoordinates(point).forEach((axis,j)=>{const label=document.createElement('label');label.textContent=axis;const input=document.createElement('input');input.type='number';input.step='.05';input.value=point[j];input.setAttribute('aria-label','Point '+(i+1)+' '+axis);if(sketch.kind==='revolve'&&j===0)input.min=0;input.onchange=()=>{try{const value=numberValue(input,'point '+(i+1)+' '+axis,sketch.kind==='revolve'&&j===0?0:-Infinity);point[j]=value;sketch.selected=i;error('');drawSketch();}catch(e){error(e.message);input.value=point[j];}};label.append(input);row.append(label);});host.append(row);
  });
}
function numberControl(id,title,value,min,step='.1'){
  const label=document.createElement('label');label.className='form-label';label.textContent=title;const input=document.createElement('input');input.id=id;input.type='number';input.step=step;input.value=value;if(min!==undefined)input.min=min;label.append(input);$('shape-parameters').append(label);
}
function setBuildKind(kind,points){
  $('build-kind').value=kind;sketch.kind=kind;sketch.points=clone(points||sketchSeeds[kind]||[]);sketch.selected=0;sketch.view=null;state.profileTarget=null;$('edit-sketch-actions').hidden=true;
  const isSketch=!!sketchSeeds[kind];$('sketch-panel').hidden=!isSketch;$('shape-parameters').replaceChildren();
  if(kind==='extrude'||kind==='cylinder')numberControl('build-height',kind==='extrude'?'Extrusion depth · local Y':'Height · local Y',kind==='extrude'?.4:2,.000001);
  if(['sphere','cylinder','rounded_box','sweep'].includes(kind))numberControl('build-radius',kind==='sweep'?'Round section radius':'Radius',kind==='sweep'?.15:kind==='rounded_box'?.15:1,.000001);
  if(['box','rounded_box'].includes(kind)){const label=document.createElement('div');label.className='form-label';label.textContent='Dimensions · XYZ';const host=document.createElement('div');host.id='build-size';host.className='vector-fields';label.append(host);$('shape-parameters').append(label);makeVector(host,[2,2,2]);}
  if(kind==='torus'){numberControl('build-major','Major radius',1.1,.000001);numberControl('build-minor','Tube radius',.25,.000001);}
  if(kind==='sweep'){const label=document.createElement('label');label.className='checkbox-label';const input=document.createElement('input');input.id='sweep-closed';input.type='checkbox';input.onchange=()=>drawSketch();label.append(input,' Close the path');$('shape-parameters').append(label);}
  $('sketch-title').textContent=kind==='revolve'?'Revolve section · radius / Y':kind==='sweep'?'Path · X / Z projection':'Extrude section · X / Z';
  $('sketch-help').textContent=kind==='revolve'?'Full turn around local Y. Radius stays nonnegative. The seed has an inner wall and closed base.':kind==='sweep'?'Drag points in X / Z; set Y in the rows for a 3D path. A circular section follows straight segments with rounded ends and joins.':'Drag points or use the coordinate rows. The last edge closes the polygon; crossed edges are rejected.';
  makeVector($('build-rotation'),kind==='revolve'||kind==='cylinder'||kind==='torus'?[90,0,0]:[0,0,0]);
  if(isSketch){fitSketch();drawPointRows();}
}
function buildNode(){
  const kind=$('build-kind').value,node={type:kind,center:readVector('build-position'),rotation:readVector('build-rotation'),material:numberValue($('build-material'),'material',0)};
  if(kind==='extrude'||kind==='revolve')node.profile={points:clone(sketch.points)};
  if(kind==='extrude'||kind==='cylinder')node.height=numberValue($('build-height'),'height',Number.EPSILON);
  if(['sphere','cylinder','rounded_box','sweep'].includes(kind))node.radius=numberValue($('build-radius'),'radius',Number.EPSILON);
  if(kind==='box'||kind==='rounded_box'){node.size=readVector('build-size');if(node.size.some(value=>value<=0))throw Error('Every box dimension must be positive.');}
  if(kind==='torus'){node.major_radius=numberValue($('build-major'),'major radius',Number.EPSILON);node.minor_radius=numberValue($('build-minor'),'tube radius',Number.EPSILON);}
  if(kind==='sweep'){node.path=clone(sketch.points);node.closed=$('sweep-closed').checked;}
  return node;
}
function nodeBounds(node){
  let minimum,maximum;
  if(node.type==='extrude'){minimum=[Math.min(...node.profile.points.map(p=>p[0])),-node.height/2,Math.min(...node.profile.points.map(p=>p[1]))];maximum=[Math.max(...node.profile.points.map(p=>p[0])),node.height/2,Math.max(...node.profile.points.map(p=>p[1]))];}
  else if(node.type==='revolve'){const radius=Math.max(...node.profile.points.map(p=>p[0]));minimum=[-radius,Math.min(...node.profile.points.map(p=>p[1])),-radius];maximum=[radius,Math.max(...node.profile.points.map(p=>p[1])),radius];}
  else if(node.type==='sweep'){minimum=[0,1,2].map(i=>Math.min(...node.path.map(p=>p[i]))-node.radius);maximum=[0,1,2].map(i=>Math.max(...node.path.map(p=>p[i]))+node.radius);}
  else{const size=node.size?node.size.map(v=>v/2):node.type==='cylinder'?[node.radius,node.height/2,node.radius]:node.type==='torus'?[node.major_radius+node.minor_radius,node.minor_radius,node.major_radius+node.minor_radius]:[node.radius,node.radius,node.radius];minimum=size.map(v=>-v);maximum=size;}
  const rotation=node.rotation.map(v=>v*Math.PI/180);const points=[];
  for(let i=0;i<8;i++){let [x,y,z]=[0,1,2].map(j=>(i&(1<<j))?maximum[j]:minimum[j]);let c=Math.cos(rotation[0]),s=Math.sin(rotation[0]);[y,z]=[c*y-s*z,s*y+c*z];c=Math.cos(rotation[1]);s=Math.sin(rotation[1]);[x,z]=[c*x+s*z,-s*x+c*z];c=Math.cos(rotation[2]);s=Math.sin(rotation[2]);[x,y]=[c*x-s*y,s*x+c*y];points.push([x+node.center[0],y+node.center[1],z+node.center[2]]);}
  const lo=[0,1,2].map(i=>Math.min(...points.map(p=>p[i]))),hi=[0,1,2].map(i=>Math.max(...points.map(p=>p[i])));const pad=Math.max(.25,...hi.map((v,i)=>(v-lo[i])*.18));return [lo.map(v=>v-pad),hi.map(v=>v+pad)];
}
function loadSelectedSketch(){
  try{const node=nodeAt(),kind=node.type;if(!sketchSeeds[kind])throw Error('Select an extrusion, revolve or sweep.');const profile=typeof node.profile==='string'?state.scene.profiles?.[node.profile]:node.profile;setBuildKind(kind,kind==='sweep'?node.path:profile?.points);makeVector($('build-position'),node.translate||node.center||[0,0,0]);makeVector($('build-rotation'),node.rotation||[0,0,0]);$('build-material').value=node.material||0;if($('build-height'))$('build-height').value=node.height;if($('build-radius'))$('build-radius').value=node.radius;if($('sweep-closed'))$('sweep-closed').checked=!!node.closed;state.profileTarget={path:pointerFor(state.selected),epoch:state.epoch,kind};$('edit-sketch-actions').hidden=false;chooseTab('build');drawSketch();}catch(e){error(e.message);}
}

makeVector($('build-position'),[0,0,0]);makeVector($('duplicate-delta'),[1,0,0]);setBuildKind('extrude');
$('new-btn').onclick=()=>{chooseTab('build');$('new-model-btn').focus();};
$('build-kind').onchange=()=>setBuildKind($('build-kind').value);
$('sketch-fit').onclick=fitSketch;$('sketch-reset').onclick=()=>setBuildKind(sketch.kind);
$('point-add').onclick=()=>{
  const limit=sketch.kind==='sweep'?128:256;if(sketch.points.length>=limit){error('This construction allows at most '+limit+' points.');return;}
  const i=sketch.selected,p=sketch.points[i],next=sketch.points[(i+1)%sketch.points.length];const point=sketch.kind==='sweep'&&i===sketch.points.length-1?p.map((v,j)=>v+(j===0?.3:0)):p.map((v,j)=>(v+next[j])/2);sketch.points.splice(i+1,0,point);sketch.selected=i+1;drawSketch();drawPointRows();
};
$('point-remove').onclick=()=>{const minimum=sketch.kind==='sweep'?($('sweep-closed').checked?3:2):3;if(sketch.points.length<=minimum)return;sketch.points.splice(sketch.selected,1);sketch.selected=Math.min(sketch.selected,sketch.points.length-1);drawSketch();drawPointRows();};
$('sketch').addEventListener('pointerdown',event=>{const point=event.target.closest('[data-point]');if(!point)return;event.preventDefault();sketch.selected=Number(point.dataset.point);sketch.drag=sketch.selected;$('sketch').setPointerCapture?.(event.pointerId);drawSketch();drawPointRows();});
$('sketch').addEventListener('pointermove',event=>{if(sketch.drag===null)return;const rect=$('sketch').getBoundingClientRect();if(!rect.width||!rect.height)return;const x=(event.clientX-rect.left)*280/rect.width,y=(event.clientY-rect.top)*200/rect.height;updateSketchPoint(sketch.drag,(x-140)/sketch.view.scale+sketch.view.x,(100-y)/sketch.view.scale+sketch.view.y);drawSketch();drawPointRows();});
for(const type of ['pointerup','pointercancel'])$('sketch').addEventListener(type,()=>sketch.drag=null);
$('build-form').onsubmit=event=>{event.preventDefault();try{const id=identifier('part-id','a part ID'),role=$('part-role').value.trim(),node=buildNode();construct({operations:[{op:'add_part',id,...(role?{role}:{}),node}]},id);}catch(e){error(e.message);}};
$('new-model-btn').onclick=()=>{try{
  const id=identifier('part-id','a part ID'),role=$('part-role').value.trim(),node=buildNode();
  runAction('Starting model',async context=>{const scene={version:1,bounds:nodeBounds(node),materials:clone(context.scene.materials),root:{type:'union',children:[node]},assembly:{parts:[{id,path:'/root/children/0',...(role?{role}:{})}],constraints:[]}};await api('/api/validate',{scene});ensureCurrent(context);acceptScene(context,scene,['children',0],'Started model with '+id);$('project-name').textContent=id;$('view-title').textContent=id;$('view-subtitle').textContent='A named, editable construction.';document.querySelectorAll('.preset').forEach(b=>b.classList.remove('active'));});
}catch(e){error(e.message);}};
$('construct-duplicate-btn').onclick=()=>{try{const id=identifier('duplicate-id','a new part ID'),source_part=identifier('duplicate-source','a source part'),delta=readVector('duplicate-delta');construct({operations:[{op:'duplicate_part',id,source_part,delta}]},id);}catch(e){error(e.message);}};
$('apply-profile-btn').onclick=()=>{try{
  const target=state.profileTarget;if(!target||target.epoch!==state.epoch||target.kind!==$('build-kind').value)throw Error('Select the node in Inspect and reopen its sketch.');const node=buildNode();const values=node.type==='sweep'?{path:node.path,radius:node.radius,closed:node.closed}:node.type==='extrude'?{profile:node.profile,height:node.height}:{profile:node.profile};
  runAction('Updating sketch',async context=>{const inspection=await apiJSON('/api/inspect',{scene:context.scene});ensureCurrent(context);const result=await apiJSON('/api/edit',{scene:context.scene,request:{expected_revision:inspection.revision,operations:[{op:'set',path:target.path,values}],require_constraints:$('construction-gate').checked}});if(result.applied!==true)throw Error('The profile edit did not apply.');acceptScene(context,result.scene,pathFor(target.path),'Sketch updated');});
}catch(e){error(e.message);}};
$('expand-bounds-btn').onclick=()=>runAction('Measuring named parts',async context=>{
  const inspection=await apiJSON('/api/inspect',{scene:context.scene});ensureCurrent(context);const scene=clone(context.scene),lo=[...scene.bounds[0]],hi=[...scene.bounds[1]];let measured=0;
  for(const part of inspection.parts||[]){const bounds=part.bounds;if(!Array.isArray(bounds)||bounds.length!==2)continue;if(!bounds.flat().every(Number.isFinite))continue;measured++;for(let i=0;i<3;i++){const margin=Math.max(.1,(bounds[1][i]-bounds[0][i])*.12);lo[i]=Math.min(lo[i],bounds[0][i]-margin);hi[i]=Math.max(hi[i],bounds[1][i]+margin);}}
  if(!measured)throw Error('No finite part bounds were available. Set the working bounds in Scene JSON.');scene.bounds=[lo,hi];await api('/api/validate',{scene});acceptScene(context,scene,state.selected,'Working bounds expanded');
});

function formSelect(host,id,title,entries){const label=document.createElement('label');label.className='form-label';label.textContent=title;const select=document.createElement('select');select.id=id;for(const [value,text] of entries){const option=document.createElement('option');option.value=value;option.textContent=text;select.append(option);}label.append(select);host.append(label);return select;}
function formNumber(host,id,title,value,min=0,max){const label=document.createElement('label');label.className='form-label';label.textContent=title;const input=document.createElement('input');input.id=id;input.type='number';input.step='any';input.min=min;if(max!==undefined)input.max=max;input.value=value;label.append(input);host.append(label);}
function formVector(host,id,title,values){const label=document.createElement('div');label.className='form-label';label.textContent=title;const row=document.createElement('div');row.id=id;row.className='vector-fields';makeVector(row,values);label.append(row);host.append(label);}
function drawFeatureOptions(){
  const host=$('feature-options'),type=$('feature-type').value;host.replaceChildren();
  if(type==='cylinder_end'||type==='box_face')formSelect(host,'feature-side','Side',[[-1,'− local side'],[1,'+ local side']]);
  if(type==='box_face')formSelect(host,'feature-axis','Face axis',[['x','X'],['y','Y'],['z','Z']]);
  if(type==='declared'){
    formVector(host,'feature-point','Local datum · XYZ',[0,0,0]);
    const select=formSelect(host,'feature-direction-kind','Direction',[['none','Point only'],['axis','Axis'],['normal','Surface normal']]);
    const direction=document.createElement('div');direction.id='feature-direction-options';direction.hidden=true;formVector(direction,'feature-direction','Local direction · XYZ',[0,1,0]);host.append(direction);select.onchange=()=>direction.hidden=select.value==='none';
    host.append(note('This authored datum follows its part transform. It does not automatically follow changes to internal dimensions.'));
  }
  if(type==='cylinder_end'||type==='cylinder_axis')host.append(note('Cylinders use local Y. Unsupported composites or elliptical sections remain unknown.'));
}
function drawConstraintOptions(){
  const host=$('constraint-options'),type=$('constraint-type').value;host.replaceChildren();
  if(['coincident','coaxial','equal_radius'].includes(type))formNumber(host,'constraint-tolerance','Length tolerance · scene units',.001);
  if(type==='distance'){formNumber(host,'constraint-minimum','Minimum distance',0);formNumber(host,'constraint-maximum','Maximum distance',1);}
  if(type==='aligned')formSelect(host,'constraint-mode','Direction mode',[['same','Same direction'],['opposed','Opposite directions'],['undirected','Either direction']]);
  if(type==='aligned'||type==='coaxial')formNumber(host,'constraint-angle','Angle tolerance · degrees',.5,0,180);
}
$('feature-type').onchange=drawFeatureOptions;$('constraint-type').onchange=drawConstraintOptions;drawFeatureOptions();drawConstraintOptions();
$('feature-form').onsubmit=event=>{event.preventDefault();try{
  const feature={id:identifier('feature-id','a feature ID'),part:identifier('feature-part','a named part'),type:$('feature-type').value};
  if(feature.type==='cylinder_end'||feature.type==='box_face')feature.side=numberValue($('feature-side'),'feature side',-1,1);
  if(feature.type==='box_face')feature.axis=$('feature-axis').value;
  if(feature.type==='declared'){feature.point=readVector('feature-point');const kind=$('feature-direction-kind').value;if(kind!=='none'){feature.direction_kind=kind;feature.direction=readVector('feature-direction');if(!feature.direction.some(value=>value!==0))throw Error('A direction needs at least one nonzero component.');}}
  construct({add_features:[feature]});
}catch(e){error(e.message);}};
$('constraint-form').onsubmit=event=>{event.preventDefault();try{
  const constraint={id:identifier('constraint-id','a relationship ID'),a:identifier('constraint-a','feature A'),b:identifier('constraint-b','feature B'),type:$('constraint-type').value};
  if(constraint.a===constraint.b)throw Error('Choose two distinct features.');
  if($('constraint-tolerance'))constraint.tolerance=numberValue($('constraint-tolerance'),'length tolerance',0);
  if(constraint.type==='distance'){constraint.minimum=numberValue($('constraint-minimum'),'minimum distance',0);constraint.maximum=numberValue($('constraint-maximum'),'maximum distance',constraint.minimum);}
  if($('constraint-angle'))constraint.angle_tolerance_degrees=numberValue($('constraint-angle'),'angle tolerance',0,180);
  if(constraint.type==='aligned')constraint.mode=$('constraint-mode').value;
  construct({add_constraints:[constraint]});
}catch(e){error(e.message);}};
function detailBlock(title,value){const details=document.createElement('details');details.className='evidence';const summary=document.createElement('summary');summary.textContent=title;const pre=document.createElement('pre');pre.textContent=JSON.stringify(value,null,2);details.append(summary,pre);return details;}
function drawFeedback(result,epoch){
  state.feedback={result:clone(result),epoch};const host=$('feedback-results');host.replaceChildren();
  const header=document.createElement('div');header.className='feedback-heading';const status=document.createElement('strong');status.className='status-badge '+result.status;status.textContent=result.status;const text=document.createElement('span');const counts=result.summary||{};text.textContent=`${counts.pass||0} pass · ${counts.fail||0} fail · ${counts.unknown||0} unknown`;header.append(status,text);host.append(header);
  host.append(note(result.status==='unconstrained'?'No relationships are declared. This is not a passed design review.':'This result covers declared relationships only. Geometry, materials and undeclared collisions still need inspection.'));
  const coverage=result.coverage||{};host.append(note(`${coverage.named_parts||0} named parts · ${coverage.declared_checks||0} declared checks. Whole-scene design proof: no.`));
  if(coverage.parts_without_direct_relationships?.length)host.append(note('No direct relationship: '+coverage.parts_without_direct_relationships.join(', ')));
  for(const finding of result.findings||[]){const card=document.createElement('article');card.className='finding';const title=document.createElement('h3');title.textContent=finding.id+' · '+finding.status;card.append(title,note(finding.message||'Review the measured relationship.'),detailBlock('Measurements and evidence',finding.constraint));host.append(card);}
  for(const candidate of result.candidates||[]){if(!candidate.request||candidate.request.require_constraints!==true)continue;const card=document.createElement('article');card.className='repair-candidate';const title=document.createElement('h3');title.textContent='Proposed repair · '+candidate.finding;const operations=candidate.request.operations||[];const move=operations.map(op=>`${op.part||op.path}: ${op.delta?.map(value=>Number(value.toPrecision(5))).join(', ')||op.op}`).join('; ');const button=document.createElement('button');button.className='outlined full-width repair-btn';button.textContent='Apply guarded repair';button.onclick=()=>{
    if(epoch!==state.epoch){error('This review is stale. Run the checks again before repairing.');return;}
    runAction('Checking repair',async context=>{const update=await apiJSON('/api/edit',{scene:context.scene,request:clone(candidate.request)});if(update.applied!==true)throw Error('The repair did not apply.');acceptScene(context,update.scene,state.selected,'Guarded repair applied');const next=actionContext();const checked=await apiJSON('/api/feedback',{scene:next.scene});ensureCurrent(next);drawFeedback(checked,state.epoch);});
  };card.append(title,note(move),note(candidate.scope||'All declared checks must pass before this change applies.'),detailBlock('Review transaction',candidate.request),button);host.append(card);}
  for(const warning of result.warnings||[])host.append(note(warning.message+(warning.parts?.length?' · '+warning.parts.join(', '):'')));
  if(result.modeling_features?.length)host.append(detailBlock('Resolved features',result.modeling_features));
  if(result.limitations?.length)host.append(detailBlock('Review limits',result.limitations));
}
$('feedback-btn').onclick=()=>runAction('Reviewing declared checks',async context=>{const result=await apiJSON('/api/feedback',{scene:context.scene});ensureCurrent(context);drawFeedback(result,state.epoch);$('build-status').textContent='Review complete: '+result.status;});

$('view-mode').onchange=()=>{const mode=$('view-mode').value;$('mesh-resolution').hidden=mode==='solid';$('surface-note').textContent={solid:'Solid preview · Glass refraction requires Cycles',parts:'Display palette · click for identity · first geometric surface',depth:'Near = bright · far = dark · depth along world ray',normals:'World normal · RGB encodes X/Y/Z from −1 to +1',status:'Green = hit · pink = ambiguous · amber = unknown'}[mode];requestRender();};
$('mesh-resolution').onchange=()=>requestRender();
async function pickAt(event){
  const saved=state.frame;if(!saved){if($('view-mode').value!=='solid')message('Wait for the surface frame to finish.');return;}
  const canvas=$('preview'),rect=canvas.getBoundingClientRect(),scale=Math.min(rect.width/canvas.width,rect.height/canvas.height);if(!scale)return;
  const x=Math.floor((event.clientX-rect.left-(rect.width-canvas.width*scale)/2)/scale),y=Math.floor((event.clientY-rect.top-(rect.height-canvas.height*scale)/2)/scale);
  if(x<0||y<0||x>=canvas.width||y>=canvas.height)return;
  const scene=clone(state.scene),selectionVersion=state.selectionVersion,pickVersion=++state.pickVersion;
  $('pick-status').textContent='Resolving surface pixel…';
  try{
    const result=await apiJSON('/api/pick',{scene,frame:clone(saved.frame),pixel:[x,y]});
    if(state.frame!==saved||saved.epoch!==state.epoch||selectionVersion!==state.selectionVersion||pickVersion!==state.pickVersion)return;
    if(result.status==='hit'&&result.part_id&&result.path){const part=state.scene.assembly?.parts?.find(part=>part.id===result.part_id&&part.path===result.path);if(!part)throw Error('The picked identity is not registered in this model.');state.surfacePick=clone(result);selectNode(pathFor(part.path));chooseTab('inspect');$('pick-status').textContent='Selected '+part.id+' · sampled surface'+(Number.isInteger(result.triangle_index)?' · triangle '+result.triangle_index:'');}
    else{const reasons=Array.isArray(result.reasons)?result.reasons.filter(reason=>typeof reason==='string').map(reason=>reason.replace(/_/g,' ')).join('; '):'';$('pick-status').textContent=result.status==='background'?'No surface at this pixel.':result.status==='ambiguous'?'Ambiguous boundary. No part selected; pick farther inside a surface.':'No unique named part at this pixel. '+(reasons||'The visible geometry may be unnamed.');}
  }catch(e){if(state.frame===saved){error(e.message);$('pick-status').textContent='Pixel could not be resolved. Refresh the surface view.';}}
}
for(const [index,key] of ['inspect','build','check','json'].entries())$(key+'-tab').addEventListener('keydown',event=>{let next=null;if(event.key==='ArrowRight')next=(index+1)%4;if(event.key==='ArrowLeft')next=(index+3)%4;if(event.key==='Home')next=0;if(event.key==='End')next=3;if(next!==null){event.preventDefault();const tab=['inspect','build','check','json'][next];chooseTab(tab);$(tab+'-tab').focus();}});
