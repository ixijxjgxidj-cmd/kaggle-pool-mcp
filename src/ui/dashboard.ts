export const dashboardHtml = String.raw`<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Kaggle Pool 控制台</title>
<style>
:root{color-scheme:light;--bg:#f5f6f8;--surface:#ffffff;--text:#191919;--muted:#666666;--line:#dedfe3;--blue:#257de0;--danger:#dc3c3d;--warn:#d98a00}
:root[data-theme=dark]{color-scheme:dark;--bg:#101010;--surface:#191919;--text:#efefef;--muted:#9c9c9c;--line:#383838;--blue:#338ced;--danger:#f06565;--warn:#fbb315}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--text);font:14px/1.55 system-ui,-apple-system,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif}
button,input,select,textarea{font:inherit;color:inherit;background:var(--surface);border:1px solid var(--line);border-radius:7px;padding:7px 11px}
button{cursor:pointer}
button:hover{border-color:var(--blue)}
button.primary{background:var(--blue);border-color:var(--blue);color:#fff}
button.danger{color:var(--danger)}
:focus-visible{outline:2px solid var(--blue);outline-offset:1px}
header{display:flex;gap:10px;align-items:center;flex-wrap:wrap;padding:16px 4vw;background:var(--surface);border-bottom:1px solid var(--line)}
h1{font-size:19px;margin:0;display:flex;align-items:center;gap:8px}
.spacer{flex:1}
main{max-width:1400px;margin:auto;padding:22px 4vw}
h2{font-size:16px;margin:0 0 12px}
small,.muted{color:var(--muted)}
.kpis{display:grid;grid-template-columns:repeat(6,1fr);gap:12px;margin-bottom:20px}
.card,.kpi{background:var(--surface);border:1px solid var(--line);border-radius:12px;padding:16px}
.kpi small{display:block;margin-bottom:4px}
.kpi strong{font-size:24px}
.grid{display:grid;grid-template-columns:2fr 1fr;gap:20px}
.accounts{display:grid;gap:12px}
.lane-head{display:flex;justify-content:space-between;align-items:flex-start;gap:10px}
.badge{border:1px solid var(--line);padding:2px 8px;border-radius:20px;font-size:11px;display:inline-block}
.quota{display:grid;grid-template-columns:1fr 1fr;gap:14px;margin:10px 0 8px}
progress{width:100%;height:8px;accent-color:var(--blue)}
.alert{border-left:3px solid var(--warn);padding-left:8px;margin-top:8px;font-size:13px}
.panel{margin-top:20px}
.scroll{overflow:auto}
table{border-collapse:collapse;width:100%;white-space:nowrap}
th,td{padding:9px 10px;text-align:left;border-bottom:1px solid var(--line)}
th{color:var(--muted);font-size:12px}
.drive{padding:10px 0;border-bottom:1px solid var(--line)}
.drive:last-child{border-bottom:none}
.actions{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
.error{color:var(--danger)}
dialog{background:var(--surface);color:var(--text);border:1px solid var(--line);border-radius:12px;width:540px;max-width:95vw;padding:20px}
dialog::backdrop{background:#0008}
label{display:block;margin:11px 0;font-size:13px}
label input,label select,label textarea{display:block;width:100%;margin-top:4px}
textarea{min-height:96px;font-family:ui-monospace,Consolas,monospace;font-size:12px}
pre{white-space:pre-wrap;word-break:break-word;font-size:12px;max-height:320px;overflow:auto;margin:0}
#status{min-height:22px;margin:12px 0}
.settings label{display:flex;justify-content:space-between;align-items:center;gap:10px}
.settings input{width:92px}
.token-box{width:260px;max-width:100%}
@media(max-width:1000px){.kpis{grid-template-columns:repeat(3,1fr)}.grid{grid-template-columns:1fr}}
@media(max-width:550px){.kpis{grid-template-columns:repeat(2,1fr)}.quota{grid-template-columns:1fr}}
</style>
</head>
<body>
<header>
  <h1>Kaggle Pool 控制台 <small id="provider"></small></h1>
  <span class="spacer"></span>
  <input id="key" class="token-box" type="password" placeholder="输入 MCP_API_KEY 或 ADMIN_TOKEN" autocomplete="off" aria-label="算力池访问令牌">
  <button id="connect" class="primary">连接</button>
  <button id="theme" aria-label="切换浅色或深色主题">◐ 主题</button>
</header>
<main>
  <div class="actions">
    <button data-open="account">添加账号</button>
    <button data-open="drive">导入 Rclone 网盘</button>
    <button data-open="claim">新建实例 / 批处理</button>
    <button id="reconcile">立即对账</button>
    <button id="refresh">刷新</button>
  </div>
  <p id="status" role="status">请先在右上角填入 ADMIN_TOKEN（管理员全权限）或 MCP_API_KEY（只读/执行权限）后点击「连接」。令牌仅保存在当前页面内存，不落盘。</p>
  <section class="kpis" id="kpis"></section>
  <div class="grid">
    <section>
      <h2>账号泳道与周配额</h2>
      <div id="accounts" class="accounts"><p class="muted">连接后显示账号列表。</p></div>
    </section>
    <aside>
      <section class="card">
        <h2>Rclone 网盘中心</h2>
        <div id="drives"><p class="muted">连接后显示已配置网盘。</p></div>
        <p class="muted" style="margin:10px 0 0;font-size:12px">提示：Kaggle 容器无 /dev/fuse，不支持 FUSE 挂载；请用 read 拉取数据、backup_archive / write 归档产物。</p>
      </section>
      <section class="card panel settings">
        <h2>全局调度设置（管理员）</h2>
        <form id="settings"><p class="muted">连接后加载设置。</p></form>
      </section>
    </aside>
  </div>
  <section class="card panel">
    <h2>运行实例 · Interactive / Batch / Attached</h2>
    <div class="scroll">
      <table>
        <thead>
          <tr><th>任务 / 实例 ID</th><th>模式</th><th>硬件</th><th>账号</th><th>状态</th><th>归属 Agent</th><th>最近心跳</th><th>操作</th></tr>
        </thead>
        <tbody id="instances"></tbody>
      </table>
    </div>
  </section>
  <section class="card panel">
    <h2>最近操作结果</h2>
    <pre id="result">暂无操作记录。</pre>
  </section>
</main>
<dialog id="modal">
  <form id="editor">
    <h2 id="modal-title"></h2>
    <div id="fields"></div>
    <p id="modal-error" class="error" role="alert"></p>
    <div class="actions" style="margin-top:14px">
      <button type="submit" class="primary">保存 / 执行</button>
      <button type="button" id="close">取消</button>
    </div>
  </form>
</dialog>
<script>
const $=id=>document.getElementById(id);
let token='',pool=null,modalType='',oauthSession=null;
const esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const when=v=>v?new Date(v).toLocaleString('zh-CN'):'—';
const hours=v=>Number(v??0).toFixed(2);
const show=v=>$('result').textContent=JSON.stringify(v,null,2);
const setErr=e=>{$('status').textContent='错误：'+(e.message||e);$('status').className='error'};
const TIER_MAP={basic:'Basic 基础',verified:'Verified 已验证',competition:'Competition 竞赛'};
const MODE_MAP={interactive:'交互直连',batch:'批处理 Commit',attached:'外部纳管'};
const STATE_MAP={provisioning:'启动中',active:'运行中',idle_warning:'闲置告警',orphaned:'孤儿实例',releasing:'释放中',terminated:'已释放'};
const SETTING_LABELS={
  small_task_allow_verified_fallback:'小任务允许溢出至 Verified 池 (0/1)',
  prefer_sooner_quota_refresh:'同级优先配额更快重置的账号 (0/1)',
  idle_warning_minutes:'无心跳闲置告警阈值（分钟）',
  max_runtime_warning_minutes:'单次运行超长告警阈值（分钟）',
  default_cooldown_minutes:'400/429 默认冷却时长（分钟）'
};
async function api(path,body,method){
  if(!token)throw new Error('请先在右上角填入令牌并点击「连接」');
  const r=await fetch('/api/'+path,{method:method||(body?'POST':'GET'),headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:body?JSON.stringify(body):undefined});
  const p=await r.json();
  if(!r.ok)throw new Error(p.error||r.statusText);
  return p;
}
function render(){
  const s=pool.summary;
  $('provider').textContent='· '+(pool.provider==='real'?'真实 Kaggle 生产模式':'Mock 演示模式');
  const k=[
    ['纳管账号数',s.accounts],
    ['GPU 总剩余 (h)',hours(s.gpu_remaining_hours)],
    ['TPU 总剩余 (h)',hours(s.tpu_remaining_hours)],
    ['交互活跃实例',s.interactive_active],
    ['批处理活跃数',s.batch_active],
    ['外部占用告警',s.external_quota_alerts]
  ];
  $('kpis').innerHTML=k.map(([label,value])=>'<div class="kpi"><small>'+esc(label)+'</small><strong>'+esc(value)+'</strong></div>').join('');
  $('accounts').innerHTML=pool.accounts.map(a=>
    '<article class="card"><div class="lane-head"><div><strong>'+esc(a.label)+'</strong><br><small>'+esc(a.kaggle_username)+(a.email?' · '+esc(a.email):'')+' · '+esc(a.auth_provider)+'</small></div><span class="badge">'+esc(TIER_MAP[a.tier]||a.tier)+'</span></div>'+
    '<div class="quota">'+['gpu','tpu'].map(q=>'<div><small>'+q.toUpperCase()+' · 已用 '+hours(a[q+'_used_hours'])+' + 预留 '+hours(a[q+'_reserved_hours'])+' / '+hours(a[q+'_total_hours'])+'h</small><progress aria-label="'+q+' 周配额" max="'+Math.max(1,a[q+'_total_hours'])+'" value="'+(a[q+'_used_hours']+a[q+'_reserved_hours'])+'"></progress><small>剩余 '+hours(a[q+'_remaining_hours'])+'h · 保底 '+hours(a[q+'_reserve_floor_hours'])+'h</small></div>').join('')+'</div>'+
    '<small>配额重置：'+esc(when(a.quota_refresh_time))+' · 槽位 CPU '+a.active_cpu_count+'/'+a.max_cpu_slots+' · GPU '+a.active_gpu_count+'/'+a.max_gpu_slots+' · TPU '+a.active_tpu_count+'/'+a.max_tpu_slots+'</small>'+
    (a.external_quota_alert?'<div class="alert">⚠ 检测到池外 Kaggle 页面占用了 GPU/TPU 配额</div>':'')+
    (a.token_health==='error'?'<div class="error" style="margin-top:6px">⚠ 凭据异常：'+esc(a.last_error)+'</div>':'')+
    '<div class="actions" style="margin-top:10px"><button data-cooldown="'+esc(a.account_id)+'">清除冷却</button><button class="danger" data-del-acct="'+esc(a.account_id)+'">删除账号</button></div></article>'
  ).join('')||'<p class="muted">暂无纳管账号，可点击上方「添加账号」导入 KGAT_ 令牌或 OAuth 账号。</p>';
  $('drives').innerHTML=pool.drives.map(d=>
    '<div class="drive"><div class="lane-head"><div><strong>'+esc(d.label)+'</strong> <span class="badge">'+esc(d.access_mode==='rw'?'RW 读写':'RO 只读')+'</span></div><button class="danger" style="padding:2px 8px;font-size:12px" data-del-drv="'+esc(d.drive_id)+'">删除</button></div>'+
    '<small>'+esc(d.name)+' · 用途：'+esc(d.purpose)+' · 类型：'+esc(d.remote_type)+(d.base_path?' · 根路径：'+esc(d.base_path):'')+'</small>'+(d.notes?'<p style="margin:4px 0 0;font-size:13px">'+esc(d.notes)+'</p>':'')+'</div>'
  ).join('')||'<p class="muted">暂无网盘配置，可点击「导入 Rclone 网盘」添加。</p>';
  $('instances').innerHTML=pool.instances.map(i=>
    '<tr><td>'+esc(i.task_title||i.session_name)+'<br><small>'+esc(i.instance_id)+(i.kernel_ref?' · '+esc(i.kernel_ref):'')+'</small></td>'+
    '<td><span class="badge">'+esc(MODE_MAP[i.mode]||i.mode)+'</span></td>'+
    '<td>'+esc(i.hardware_type)+(i.machine_shape?'<br><small>'+esc(i.machine_shape)+'</small>':'')+'</td>'+
    '<td>'+esc(pool.accounts.find(a=>a.account_id===i.account_id)?.label||i.account_id)+'</td>'+
    '<td>'+esc(STATE_MAP[i.state]||i.state)+'<br><small>'+esc(i.task_progress||i.remote_status||'')+'</small></td>'+
    '<td>'+esc(i.owner_agent||'无主孤儿')+'</td>'+
    '<td>'+esc(when(i.last_heartbeat_at))+'</td>'+
    '<td><div class="actions">'+(i.state!=='terminated'?'<button data-release="'+esc(i.instance_id)+'">释放</button>':'')+((i.state==='orphaned'||i.state==='releasing')?'<button class="danger" data-kill="'+esc(i.instance_id)+'">强杀</button>':'')+(i.mode==='batch'?'<button data-logs="'+esc(i.instance_id)+'">日志</button>':'')+'</div></td></tr>'
  ).join('')||'<tr><td colspan="8" class="muted">暂无运行记录。</td></tr>';
  $('settings').innerHTML=Object.keys(SETTING_LABELS).map(k=>
    '<label><span>'+esc(SETTING_LABELS[k])+'</span><input type="number" name="'+k+'" value="'+esc(pool.settings[k])+'" min="0"></label>'
  ).join('')+'<button type="submit" style="margin-top:8px">保存设置（管理员）</button>';
}
async function refresh(){
  try{
    pool=await api('pool');
    render();
    $('status').className='';
    $('status').textContent='已连接 · 最近更新：'+when(pool.sampled_at);
  }catch(e){setErr(e)}
}
function doConnect(){
  const v=$('key').value.trim();
  if(!v){setErr(new Error('请输入 MCP_API_KEY 或 ADMIN_TOKEN'));return}
  token=v;
  $('key').value='';
  refresh();
}
$('connect').onclick=doConnect;
$('key').onkeydown=e=>{if(e.key==='Enter'){e.preventDefault();doConnect()}};
$('refresh').onclick=refresh;
$('theme').onclick=()=>{
  const theme=document.documentElement.dataset.theme==='dark'?'light':'dark';
  document.documentElement.dataset.theme=theme;
  localStorage.setItem('kaggle-pool-theme',theme);
};
document.documentElement.dataset.theme=localStorage.getItem('kaggle-pool-theme')||(matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light');
$('reconcile').onclick=async()=>{
  try{show(await api('reconcile',{refresh_quota:true,discover_orphans:true}));await refresh()}catch(e){setErr(e)}
};
const field=(name,label,type='text',value='',ph='')=>'<label>'+label+'<input name="'+name+'" type="'+type+'" value="'+esc(value)+'" placeholder="'+esc(ph)+'" autocomplete="off"></label>';
const select=(name,label,values)=>'<label>'+label+'<select name="'+name+'">'+values.map(([v,t])=>'<option value="'+esc(v)+'">'+esc(t)+'</option>').join('')+'</select></label>';
function openModal(type){
  modalType=type;
  $('modal-title').textContent=type==='account'?'添加 Kaggle 账号（管理员）':type==='drive'?'导入加密 Rclone 网盘（管理员）':'新建交互实例 / 批处理任务';
  $('modal-error').textContent='';
  if(type==='account'){
    $('fields').innerHTML=
      select('auth_provider','凭据类型',[['kaggle_api_token','KGAT_ API 令牌（推荐，自动反查用户名）'],['kaggle_oauth','Kaggle OAuth PKCE（浏览器授权码）'],['kaggle_legacy_key','旧版 kaggle.json (username + key)']])+
      field('label','账号备注名称','text','','如：Kaggle-01')+
      field('kaggle_username','Kaggle 用户名（KGAT_/OAuth 可留空自动解析）','text','','如：your_kaggle_username')+
      field('email','邮箱（可选）','email','','')+
      select('tier','账号层级',[['verified','Verified（已验证，30h GPU / 20h TPU）'],['basic','Basic（基础 CPU 池）'],['competition','Competition（竞赛高配池）']])+
      field('api_token','KGAT_ API 令牌','password','','粘贴 KGAT_ 开头的令牌')+
      field('api_key','旧版 API Key（仅 legacy 模式填写）','password','','')+
      '<p class="muted" style="font-size:12px">选 OAuth 时点击「保存 / 执行」会打开 Kaggle 授权页，复制授权码回来粘贴即可完成绑定。</p>';
  }else if(type==='drive'){
    $('fields').innerHTML=
      '<label>rclone.conf 内容（INI 格式，将在服务端加密存储）<textarea name="rclone_conf_ini" spellcheck="false" placeholder="[gdrive]\ntype = drive\n..."></textarea></label>'+
      select('access_mode','访问权限',[['ro','只读 (RO) — 仅允许拉取数据集'],['rw','读写 (RW) — 允许上传归档与中转']])+
      select('purpose','网盘用途',[['general','general（通用）'],['archive','archive（实验归档）'],['dataset','dataset（数据集库）'],['transit','transit（跨机中转）']])+
      field('base_path','默认子目录（可选）','text','','如：kaggle-runs')+
      field('notes','备注说明（可选）','text','','');
  }else{
    $('fields').innerHTML=
      select('mode','运行模式',[['interactive','Interactive Direct（交互直连 Jupyter，约 12 秒就绪）'],['batch','Batch Commit（无人值守 12h / 离线比赛）']])+
      field('agent','归属 Agent 标识','text','dashboard','')+
      field('task_title','任务标题','text','','如：LoRA 微调实验')+
      select('hardware','硬件规格',[['t4x2','T4x2 (NvidiaTeslaT4 双卡)'],['cpu','CPU'],['l4','L4 (NvidiaL4)'],['l4x1','L4x1 (NvidiaL4X1)'],['tpu_v5e8','TPU v5e-8'],['tpu_v6e8','TPU v6e-8'],['a100','A100'],['h100','H100'],['rtx_pro_6000','RTX Pro 6000']])+
      '<label>Batch 模式 Python 代码（交互模式可忽略）<textarea name="code">print("Hello Kaggle")</textarea></label>';
  }
  $('modal').showModal();
}
$('close').onclick=()=>$('modal').close();
document.addEventListener('click',async e=>{
  const el=e.target.closest('button');if(!el)return;
  if(el.dataset.open){openModal(el.dataset.open);return}
  try{
    if(el.dataset.cooldown){show(await api('accounts/'+encodeURIComponent(el.dataset.cooldown)+'/clear-cooldown',{}));await refresh()}
    if(el.dataset.delAcct){if(!confirm('确认从算力池中删除该账号？'))return;show(await api('accounts/'+encodeURIComponent(el.dataset.delAcct),undefined,'DELETE'));await refresh()}
    if(el.dataset.delDrv){if(!confirm('确认删除该网盘配置？'))return;show(await api('drives/'+encodeURIComponent(el.dataset.delDrv),undefined,'DELETE'));await refresh()}
    if(el.dataset.release){
      const i=pool.instances.find(x=>x.instance_id===el.dataset.release);
      if(!confirm('确认释放该实例？请先确保 /kaggle/working 中的重要产物已归档至网盘。'))return;
      show(await api('instances/'+encodeURIComponent(i.instance_id)+'/release',{agent:i.owner_agent||'dashboard'}));
      await refresh();
    }
    if(el.dataset.kill){
      if(!confirm('确认强制终止该孤儿/异常实例并执行回读验证？'))return;
      show(await api('instances/'+encodeURIComponent(el.dataset.kill)+'/force-terminate',{}));
      await refresh();
    }
    if(el.dataset.logs){
      const i=pool.instances.find(x=>x.instance_id===el.dataset.logs);
      show(await api('instances/'+encodeURIComponent(i.instance_id)+'/logs?agent='+encodeURIComponent(i.owner_agent||'dashboard')));
    }
  }catch(err){setErr(err)}
});
$('editor').onsubmit=async e=>{
  e.preventDefault();
  $('modal-error').textContent='';
  const b=Object.fromEntries(new FormData(e.target));
  try{
    let result;
    if(modalType==='account'){
      if(b.auth_provider==='kaggle_oauth'){
        result=await api('oauth/kaggle/start',{flow:'oauth_code',kaggle_username:b.kaggle_username||undefined,label:b.label||undefined,email:b.email||undefined,tier:b.tier});
        oauthSession=result.session_id;
        show(result);
        window.open(result.authorization_url,'_blank','noopener,noreferrer');
        $('fields').innerHTML='<p>已在新标签页打开 Kaggle 授权页面，完成授权后将页面显示的验证码粘贴到下方：</p>'+field('oauth_code','Kaggle 授权码','text','','粘贴授权码');
        modalType='oauth';
        $('modal-title').textContent='完成 Kaggle OAuth 授权';
        return;
      }
      if(b.kaggle_username)b.username=b.kaggle_username;
      if(!b.kaggle_username)delete b.kaggle_username;
      if(!b.label)delete b.label;
      if(!b.api_token)delete b.api_token;
      if(!b.api_key)delete b.api_key;
      result=await api('accounts',b);
    }else if(modalType==='oauth'){
      result=await api('oauth/kaggle/complete',{session_id:oauthSession,oauth_code:(b.oauth_code||'').trim()});
    }else if(modalType==='drive'){
      result=await api('drives',b);
    }else{
      const mode=b.mode;delete b.mode;
      if(mode==='interactive')delete b.code;
      result=await api('instances/'+(mode==='batch'?'batch':'claim'),b);
    }
    show(result);
    $('modal').close();
    e.target.reset();
    await refresh();
  }catch(err){$('modal-error').textContent=err.message||String(err)}
};
$('settings').onsubmit=async e=>{
  e.preventDefault();
  try{
    const b=Object.fromEntries([...new FormData(e.target)].map(([k,v])=>[k,Number(v)]));
    show(await api('settings',b,'PATCH'));
    await refresh();
  }catch(err){setErr(err)}
};
setInterval(()=>{if(token&&document.visibilityState==='visible')refresh()},30000);
</script>
</body>
</html>`;
