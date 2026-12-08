export const dashboard = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Organisation companion</title>
<style>body{font:16px system-ui;max-width:920px;margin:40px auto;padding:0 20px;color:#17242c;background:#f5f5f0}h1{font-size:28px}button,input,textarea,select{font:inherit;padding:10px;border:1px solid #abb4b4;border-radius:5px}button{cursor:pointer;background:#153f3b;color:white}textarea{box-sizing:border-box;width:100%;min-height:90px}pre{white-space:pre-wrap;overflow-wrap:anywhere;background:white;padding:16px;border:1px solid #d8dddd}section{margin:28px 0}li{padding:5px 0}li button{padding:4px 8px}.added{background:#e3f3e7}.removed{background:#fae6e4}label{display:block;margin:10px 0}small{color:#42575c}#token{width:70%}</style>
<h1>Organisation companion</h1><p>Private memory, organisation knowledge, and visible source activity.</p>
<label>Access token <input id="token" type="password" autocomplete="off" placeholder="Paste your personal API token"></label><button id="connect">Connect</button><p id="identity" role="status"></p>
<section><h2>Ask</h2><textarea id="prompt" placeholder="Find the approved launch assets and current brand guidance"></textarea><label>Context <select id="audience"><option value="private">Private</option><option value="shared">Organisation only</option></select></label><button id="ask">Send</button> <button id="stop">Stop run</button> <button id="history">Recent runs</button><ul id="runs"></ul><p id="status" role="status"></p><pre id="answer"></pre><details open><summary>Sources and activity</summary><ul id="activity"></ul></details></section>
<section><h2>Documents and assets</h2><p><small>Uploads default to private. Maintainers may share a document with their organisation.</small></p><input id="file" type="file"><select id="scope"><option value="private">Private</option><option value="organisation">Organisation</option></select><details><summary>Asset details</summary>
<label>Campaign <input id="campaign"></label>
<label>Approval <select id="approval"><option>unknown</option><option>draft</option><option>approved</option></select></label>
<label>Usage rights <input id="rights"></label><label>Expiry <input id="expiry" type="date"></label>
</details><button id="upload">Upload</button>
<label>Find documents and assets <input id="source-query" placeholder="Title, campaign or usage rights"></label>
<label>Scope <select id="scope-filter"><option value="">All available</option><option value="organisation">Organisation</option><option value="private">Private</option></select></label>
<label>Approval <select id="approval-filter"><option value="">Any</option><option>approved</option><option>draft</option><option>unknown</option></select></label>
<label><input type="checkbox" id="expired-filter"> Expired only</label>
<button id="sources">Search</button> <button id="previous" disabled>Previous</button> <button id="next" disabled>Next</button>
<p id="source-status" role="status"></p><ul id="inventory"></ul>
<details><summary>Connector snapshots</summary><button id="snapshots">Refresh snapshots</button><ul id="snapshot-list"></ul></details>
<pre id="source-preview" hidden></pre><fieldset id="asset-edit" hidden><legend>Update selected asset</legend>
<label>Campaign <input id="edit-campaign"></label>
<label>Approval <select id="edit-approval"><option>unknown</option><option>draft</option><option>approved</option></select></label>
<label>Usage rights <input id="edit-rights"></label>
<label>Expiry <input id="edit-expiry" type="date"></label>
<button id="update-asset">Save asset details</button></fieldset></section>
<section><h2>Your memory</h2><input id="key" placeholder="Preference name"><input id="value" placeholder="Preference value"><button id="remember">Save</button><button id="forget">Delete key</button><button id="memory">Show memory</button><p id="memory-status" role="status"></p><pre id="memories"></pre></section>
<section><h2>Document proposals</h2><button id="proposals">Refresh proposals</button><p id="proposal-status" role="status"></p><ul id="changes"></ul><div id="proposal-preview" hidden><h3>Changes</h3><pre id="diff"></pre><details><summary>Full documents</summary><h3>Current document</h3><pre id="current-document"></pre><h3>Proposed document</h3><pre id="proposed-document"></pre></details><button id="apply">Apply proposal</button> <button id="reject">Reject proposal</button></div></section>
<section id="admin" hidden><h2>Members</h2><button id="members">Refresh members</button><p id="member-status" role="status"></p><ul id="member-list"></ul></section>
<script>
const el=id=>document.getElementById(id);let current=null,poll=null,selectedSource=null,selectedProposal=null,viewer=null,offset=0,connectedToken='';
const pageSize=25;
const conversation=Array.from(crypto.getRandomValues(new Uint8Array(16)), value=>value.toString(16).padStart(2,'0')).join('');
async function api(path,method='GET',data){
  const token=connectedToken;
  if(!token)throw Error('Enter a token and connect');
  const response=await fetch('/api/'+path,{method,headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:data===undefined?undefined:JSON.stringify(data)});
  const result=await response.json();
  if(token!==connectedToken)throw Error('Connection changed');
  if(!response.ok)throw Error(result.error);return result
}
const show=(id,value)=>el(id).textContent=typeof value==='string'?value:JSON.stringify(value,null,2);
function runAction(fn,status){show(status,'');return Promise.resolve().then(fn).catch(e=>show(status,e.message))}
function handler(id,fn,status='status'){el(id).onclick=()=>runAction(fn,status)}
function itemList(id,rows,render,empty){
  const list=el(id);list.replaceChildren();
  for(const row of rows){const item=document.createElement('li');render(item,row);list.append(item)}
  if(!rows.length){const item=document.createElement('li');item.textContent=empty;list.append(item)}
}
function action(label,fn,status='status'){
  const button=document.createElement('button');button.type='button';button.textContent=label;
  button.onclick=()=>runAction(fn,status);return button;
}
function disconnect(){
  connectedToken='';viewer=null;current=null;selectedSource=null;selectedProposal=null;offset=0;
  clearInterval(poll);poll=null;
  for(const id of ['identity','status','answer','activity','runs','source-status','inventory','snapshot-list','source-preview','memories','memory-status','changes','diff','current-document','proposed-document','proposal-status','member-list','member-status'])show(id,'');
  for(const id of ['asset-edit','source-preview','proposal-preview','admin'])el(id).hidden=true;
  for(const id of ['key','value','prompt','edit-campaign','edit-rights','edit-expiry'])el(id).value='';
}
el('token').addEventListener('input',disconnect);
handler('connect',async()=>{
  const token=el('token').value.trim();
  if(token!==connectedToken){disconnect();connectedToken=token}
  viewer=await api('me');show('identity',viewer.id+' · '+viewer.org+' · '+viewer.role);
  el('admin').hidden=viewer.role!=='admin';await refreshSources()
},'identity');
handler('history',async()=>itemList('runs',await api('runs'),(item,run)=>{
  item.append(action((run.prompt.slice(0,75)||'Run removed after source deletion')+' · '+run.state,async()=>{
    if(poll)throw Error('Wait for the active run or stop it first');current=run.id;await refresh();
  }));
},'No recent runs.'));
async function refresh(){const run=await api('runs/'+current);show('status',run.state+' · '+run.id+(run.stale?' · Source updated since this run':''));show('answer',run.answer||run.error||'');itemList('activity',await api('runs/'+current+'/activity'),(item,event)=>{
  const detail=JSON.parse(event.detail);const label=detail.title||detail.tool||event.source||'';
  item.textContent=event.kind.replaceAll('.',' ')+' '+label+(event.revision?' · revision '+event.revision.slice(0,10):'');
  if(event.source)item.append(' ',action('View current source',()=>viewSource(event.source)));
},'No activity yet.');if(!['queued','running'].includes(run.state)){clearInterval(poll);poll=null}}
handler('ask',async()=>{if(poll)throw Error('Wait for this run or stop it');const run=await api('runs','POST',{prompt:el('prompt').value,conversation,audience:el('audience').value});current=run.id;poll=setInterval(()=>refresh().catch(e=>{clearInterval(poll);poll=null;show('status',e.message)}),1000);await refresh()});
handler('stop',async()=>{if(current){await api('runs/'+current+'/cancel','POST',{});await refresh()}});
async function viewSource(id){
  const source=await api('sources/'+id);
  const metadata=JSON.parse(source.metadata);
  selectedSource=source;
  el('source-preview').hidden=false;
  show('source-preview',source.title+' · '+source.revision+String.fromCharCode(10,10)+JSON.stringify(metadata,null,2)+String.fromCharCode(10,10)+source.content);
  const editable=source.owner===viewer?.id&&source.scope==='private'||['maintainer','admin'].includes(viewer?.role)&&source.scope==='organisation';
  el('asset-edit').hidden=!editable||source.mime==='application/vnd.companion.connector+json';
  if(!el('asset-edit').hidden){
    el('edit-campaign').value=metadata.campaign||'';
    el('edit-approval').value=metadata.approval||'unknown';
    el('edit-rights').value=metadata.usageRights||'';
    el('edit-expiry').value=metadata.expiry||'';
  }
}
async function downloadSource(id){
  const token=connectedToken;
  const response=await fetch('/api/sources/'+id+'/download',{headers:{authorization:'Bearer '+token}});
  if(token!==connectedToken)throw Error('Connection changed');
  if(!response.ok)throw Error((await response.json()).error);
  const href=URL.createObjectURL(await response.blob());const link=document.createElement('a');
  link.href=href;link.download=(response.headers.get('content-disposition')||'').split('"')[1]||'source';
  link.click();setTimeout(()=>URL.revokeObjectURL(href),1000);
}
async function deleteSource(source){
  if(!confirm('Delete '+source.title+'? Answers and activity that used it will be removed.'))return;
  await api('sources/'+source.id,'DELETE');
  if(selectedSource?.id===source.id){selectedSource=null;el('source-preview').hidden=true;el('asset-edit').hidden=true}
  await refreshSources();
  if(source.connector)await refreshSnapshots();
}
async function refreshSources(){
  const params=new URLSearchParams({limit:String(pageSize+1),offset:String(offset),q:el('source-query').value.trim(),scope:el('scope-filter').value,approval:el('approval-filter').value});
  if(!params.get('scope'))params.delete('scope');
  if(el('expired-filter').checked)params.set('expired','true');
  const rows=await api('sources?'+params);
  el('previous').disabled=offset===0;el('next').disabled=rows.length<=pageSize;
  itemList('inventory',rows.slice(0,pageSize),(item,source)=>{
    item.append(action(source.title,()=>viewSource(source.id),'source-status'),' '+source.scope+' · '+source.mime+(source.expired?' · Expired ':' '),action('Download',()=>downloadSource(source.id),'source-status'));
    if(source.scope==='private'||['maintainer','admin'].includes(viewer?.role))item.append(' ',action('Delete',()=>deleteSource(source),'source-status'));
  },'No documents available.');
}
async function refreshSnapshots(){
  itemList('snapshot-list',await api('connector-snapshots'),(item,source)=>{
    item.append(action(source.title,()=>viewSource(source.id),'source-status'),' ',action('Delete',()=>deleteSource({...source,connector:true}),'source-status'));
  },'No connector snapshots.');
}
const assetDetails=(prefix='')=>({campaign:el(prefix+'campaign').value.trim()||null,approval:el(prefix+'approval').value||'unknown',usageRights:el(prefix+'rights').value.trim()||null,expiry:el(prefix+'expiry').value||null});
handler('sources',async()=>{offset=0;await refreshSources()},'source-status');
handler('previous',async()=>{offset=Math.max(0,offset-pageSize);await refreshSources()},'source-status');
handler('next',async()=>{offset+=pageSize;await refreshSources()},'source-status');
handler('snapshots',refreshSnapshots,'source-status');
handler('update-asset',async()=>{if(!selectedSource)return;await api('sources/'+selectedSource.id,'PATCH',{metadata:assetDetails('edit-')});await viewSource(selectedSource.id);show('source-status','Asset details saved.')},'source-status');
handler('upload',async()=>{const f=el('file').files[0];if(!f)throw Error('Choose a file');if(f.size>8*1024*1024)throw Error('File limit is 8 MiB');const base64=await new Promise((resolve,reject)=>{const reader=new FileReader();reader.onload=()=>resolve(reader.result.split(',')[1]);reader.onerror=reject;reader.readAsDataURL(f)});await api('sources','POST',{title:f.name,base64,scope:el('scope').value,metadata:assetDetails()});for(const id of ['file','campaign','rights','expiry'])el(id).value='';el('approval').value='unknown';await refreshSources();show('source-status','Upload complete.')},'source-status');
handler('memory',async()=>show('memories',await api('memory')),'memory-status');
handler('remember',async()=>{await api('memory','PUT',{key:el('key').value,value:el('value').value});show('memories',await api('memory'))},'memory-status');
handler('forget',async()=>{await api('memory/'+encodeURIComponent(el('key').value),'DELETE');show('memories',await api('memory'))},'memory-status');
function showDiff(before,after){
  const a=before.split(String.fromCharCode(10)),b=after.split(String.fromCharCode(10));
  const view=el('diff');view.replaceChildren();
  if(before===after){show('diff','No text changes.');return}
  if(a.length>300||b.length>300){show('diff','Open Full documents to compare changes in this longer document.');return}
  const widths=b.length+1;
  const common=new Uint16Array((a.length+1)*widths);
  for(let i=a.length-1;i>=0;i--)for(let j=b.length-1;j>=0;j--)
    common[i*widths+j]=a[i]===b[j]?1+common[(i+1)*widths+j+1]:Math.max(common[(i+1)*widths+j],common[i*widths+j+1]);
  for(let i=0,j=0;i<a.length||j<b.length;){
    const line=document.createElement('div');
    if(i<a.length&&j<b.length&&a[i]===b[j]){line.textContent='  '+a[i++];j++}
    else if(i<a.length&&(j>=b.length||common[(i+1)*widths+j]>=common[i*widths+j+1])){line.textContent='− '+a[i++];line.className='removed'}
    else{line.textContent='+ '+b[j++];line.className='added'}
    view.append(line);
  }
}
async function refreshProposals(){
  itemList('changes',await api('proposals'),(item,proposal)=>{
    item.append(action(proposal.title+' · '+proposal.state,async()=>{
      const source=await api('sources/'+proposal.source);
      selectedProposal=proposal.id;el('proposal-preview').hidden=false;
      show('current-document',source.content);show('proposed-document',proposal.content);showDiff(source.content,proposal.content);
      el('apply').disabled=proposal.state!=='pending'||proposal.revision!==source.revision;
      el('reject').disabled=proposal.state!=='pending';
      show('proposal-status',proposal.revision!==source.revision&&proposal.state==='pending'?'Source updated since this proposal was drafted.':'');
    },'proposal-status'));
  },'No proposals.');
}
handler('proposals',refreshProposals,'proposal-status');
for(const decision of ['apply','reject'])handler(decision,async()=>{
  if(!selectedProposal)return;
  await api('proposals/'+selectedProposal+'/'+decision,'POST',{});
  el('proposal-preview').hidden=true;await refreshProposals();await refreshSources();
},'proposal-status');
async function refreshMembers(){
  itemList('member-list',await api('members'),(item,member)=>{
    item.append(member.id+' · '+member.role+(member.disabled?' · disabled':''));
    if(member.id===viewer?.id)return;
    const path='members/'+encodeURIComponent(member.id);
    const role=document.createElement('select');
    role.setAttribute('aria-label','Role for '+member.id);
    for(const name of ['reader','member','maintainer','admin'])role.add(new Option(name,name));
    role.value=member.role;
    item.append(' ',role,' ',action('Save role',async()=>{
      await api(path,'PATCH',{role:role.value});await refreshMembers()
    },'member-status'),' ',action(member.disabled?'Enable':'Disable',async()=>{
      await api(path,'PATCH',{disabled:!member.disabled});await refreshMembers()
    },'member-status'));
  },'No members.');
}
handler('members',refreshMembers,'member-status');
</script></html>`;
