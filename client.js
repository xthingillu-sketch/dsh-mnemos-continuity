window.__ModuleLoader__.load({
  id: 'dsh-mnemos-continuity',
  factory(require) {
    const h = require('react').createElement
    const { SettingsForm, SettingsFormModel, SettingsValueField, settingsNumberField, settingsTextField, Switch, Button } = require('@deepseek-ai/dsh-client-ui-primitives/client')
    // Scoped, theme-relative hierarchy: page > section > permission rows.
    const line='1px solid color-mix(in srgb, currentColor 13%, transparent)'
    const full={gridColumn:'1 / -1'}
    const stack={display:'grid',gridTemplateColumns:'minmax(0,1fr)',gap:16,minWidth:0,overflowWrap:'anywhere'}
    const card={...stack,gap:0,border:line,borderRadius:12,padding:'0 clamp(12px, 3%, 20px)'}
    const row={display:'flex',alignItems:'center',gap:12,minWidth:0,paddingBlock:13}
    const minor={fontSize:13,lineHeight:1.55,opacity:0.76,margin:'3px 0 0',overflowWrap:'anywhere'}
    const title={fontSize:15,fontWeight:650,lineHeight:1.5,margin:0}
    const summary={cursor:'pointer',paddingBlock:12,fontSize:14,fontWeight:550,lineHeight:1.5}
    const branch={borderInlineStart:'2px solid color-mix(in srgb, currentColor 18%, transparent)',paddingInlineStart:14,margin:'0 0 12px 4px'}
    const header=(name,note)=>h('div',{style:{paddingBlock:14}},h('h3',{style:title},name),note&&h('p',{style:minor},note))
    const intro=(text,mode)=>h('div',{style:{...row,paddingBlock:0,flexWrap:'wrap',gap:8}},
      h('span',{style:{fontSize:12,padding:'3px 9px',borderRadius:6,background:'color-mix(in srgb, currentColor 8%, transparent)',fontWeight:600}},mode),
      h('span',{style:{...minor,margin:0,flex:'1 1 220px'}},text))
    const noteStyle={...minor,margin:'0 0 12px'}
    const fields = [
      ['外部模块','externalModulesEnabled','启用外部模块','关闭后，所有模块均不可检索、导入和调用。保留原有权限。','bool'],
      ["Ollama","allow_ollama","启用 Ollama","关闭后从网关隐藏，并阻止后续调用。","bool"],
      ["Ollama","allow_ollama_models","列出本地已安装模型","models","bool"],
      ["Ollama","allow_ollama_running","查看当前已加载模型","running","bool"],
      ["Ollama","allow_ollama_version","读取 Ollama 版本","version","bool"],
      ["维护与归档","heartbeatEnabled","对话开始时唤醒心跳","关闭后不再随新对话唤醒；手动启停仍可用。","bool"],
      ["维护与归档","archiveMinAgeMs","短期记忆归档年龄","毫秒。减少会更早归档，默认 86400000（24 小时）。",0],
      ["维护与归档","archiveMaxShort","短期记忆条数上限","超过后在下一轮维护中尝试归档。",0],
      ["自动整理","curationEnabled","自动整理身份和经验","关闭只停止自动触发，不影响手动整理。自动整理需配置专用提供方与模型。","bool"],
      ["自动整理","curationProvider","整理专用 · 提供方","自动整理要求专用提供方和模型齐全。手动整理也优先用此路由。","text"],
      ["自动整理","curationModel","整理专用 · 模型","专用配置都空时，只有手动整理可用会话路由。只填一项则拒绝调用。","text"],
      ["自动整理","curationFailureCooldownMinutes","整理失败后的重试冷却","分钟。自动整理失败后等待多久再试；成功应用后按到期条件。",1],
      ["自动整理","identityCandidateTrigger","身份候选触发条数","候选达到此数量时进入整理判断。",1],
      ["自动整理","identityFallbackDays","身份整理兜底周期","天。未达候选条数时仍按周期检查。",1],
      ["自动整理","identityCooldownHours","身份整理冷却时间","小时。避免连续触发整理。",1],
      ["自动整理","experienceIntervalDays","经验整理周期","天。缩短周期会增加模型调用。",1],
      ["身份与上下文","autobiographyBudget","旧版自传体预算","仅兼容旧版。当前版本按画像和行为约束分别计字，此项不生效。",1],
      ["身份与上下文","identityPortraitBudget","自我画像预算","字符。独立于行为约束。",1],
      ["身份与上下文","identityRuleBudget","行为约束预算","字符。缩小后可能减少注入内容。",1],
      ["技能管理","reviewEnabled","自动评审技能","关闭后暂停自动评审与遗漏检查。","bool"],
      ["技能管理","reviewMaxPerCycle","每轮评审上限","条。增大后每轮可能调用更多模型。",1],
      ["技能管理","missMaxPerCycle","每轮技能漏用检查上限","会话数。增大后每轮可能调用更多模型。",1],
      ["技能管理","maxSkills","技能容量","达到上限后，新技能只暂存。",0],
      ["技能管理","createWriteBack","新建技能自动写入","通过审核后写入技能目录；关闭则暂存。","bool"],
      ["技能管理","reviewWriteBack","允许自动修改已有技能","通过评审后可修改技能文件；关闭则仅留建议。","bool"],
      ["模型路由","validateProvider","隔离验证 · 提供方","填写已配置的提供方 ID，不填写密钥。","text"],
      ["模型路由","validateModel","隔离验证 · 模型","填模型 ID，未指定时按现有路由选择。","text"],
      ["模型路由","auxProvider","验证备用 · 提供方","主路由不可用时使用的提供方 ID。","text"],
      ["模型路由","auxModel","验证备用 · 模型","备用模型 ID。","text"],
      ["模型路由","reviewProvider","技能评审 · 提供方","影响新技能验证和下一次技能评审。","text"],
      ["模型路由","reviewModel","技能评审 · 模型","填写已配置的模型 ID。","text"],
    ]
    const labels = { unavailable:'当前实例未提供设置。', readOnly:'当前设置只读。', saveFailed:'保存未成功，草稿已保留。请检查输入或其他窗口的更改。', save:'保存更改', saving:'正在保存…' }
    function spec([,field,,,kind]) {
      if (kind === 'bool') return {field, format: v => String(v === true), parse: t => ({kind:'set',value:t==='true'})}
      if (kind === 'text') return settingsTextField(field)
      const raw = settingsNumberField(field)
      return {...raw, parse(text) {
        const write = raw.parse(text)
        return write && (write.kind==='clear' || (Number.isSafeInteger(write.value) && write.value>=kind)) ? write : undefined
      }}
    }
    const {useState,useEffect,useRef} = require('react')
    const {SettingsSecretField,Input} = require('@deepseek-ai/dsh-client-ui-primitives/client')
    // Only the service id and slot name enter the public directory. Values never enter form drafts.
    function slotRef(name) {
      if(typeof name!=='string'||name.includes('---')||!/^[a-z][a-z0-9-]{0,29}:[a-z][a-z0-9-]{0,29}$/.test(name))return null
      return 'MNEMOS_SVC_'+name.replaceAll('-','_').replace(':','___').toUpperCase()
    }
    // Public labels are independent from immutable, randomly generated host references.
    function Operations({scope,api,locked}) {
      const snap=scope.getSnapshot(),items=snap.value?.operationSlots??[]
      const [draft,setDraft]=useState(''),[filter,setFilter]=useState(''),[busy,setBusy]=useState(false),[msg,setMsg]=useState('')
      const label=draft.trim(),disabled=locked||busy||!snap.writable||!Number.isInteger(snap.revision)
      const valid=/^[a-z0-9一-鿿][a-z0-9一-鿿 _-]{0,39}$/i
      if(!Array.isArray(items)||items.length>64||items.some(x=>typeof x!=='string'||!/^[a-f0-9]{32}:/.test(x)||!valid.test(x.slice(33)))||new Set(items.map(x=>x.slice(0,32))).size!==items.length)return h('p',null,'操作凭据目录异常，已停止编辑。')
      const duplicate=items.some(x=>x.slice(33).toLowerCase()===label.toLowerCase())
      async function change(remove){
        if(disabled||(!remove&&(!valid.test(label)||duplicate||items.length>=64)))return
        setBusy(true);setMsg('')
        try{
          const next=remove?items.filter(x=>x!==remove):[...items,crypto.randomUUID().replaceAll('-','')+':'+label]
          const ops=[{op:'set',path:['operationSlots'],value:next}]
          const keep=(snap.value?.operationDirect??[]).filter(id=>items.some(n=>n.startsWith(id+':')&&n!==remove))
          if(keep.length!==(snap.value?.operationDirect??[]).length)ops.push({op:'set',path:['operationDirect'],value:keep})
          if(!await scope.mutate(ops,snap.revision))throw Error()
          setDraft('');setFilter('');setMsg(remove?'空条目已移除。':'已创建，请展开条目录入凭据。')
        }catch{setMsg('目录未保存，请检查最新状态。')}finally{setBusy(false)}
      }
      const shown=items.filter(x=>x.slice(33).toLowerCase().includes(filter.trim().toLowerCase()))
      return h('div',null,
        h('p',null,'不绑定模块。用途名称公开，请勿填写密码。仅在条目内录入凭据，保存后不显示原文。'),
        h(Input,{'aria-label':'操作用途名称',value:draft,placeholder:'例如：备份归档',maxLength:40,disabled,onChange:e=>setDraft(e.target.value)}),
        h(Button,{disabled:disabled||duplicate||!valid.test(label)||items.length>=64,onClick:()=>change(null)},'添加操作凭据'),
        h('div',{role:'status'},duplicate?'名称已存在':label&&!valid.test(label)?'请使用中文、字母、数字、空格、下划线或短横线。':msg),
        items.length>0&&h(Input,{'aria-label':'按操作用途查找',value:filter,placeholder:'按用途查找',onChange:e=>setFilter(e.target.value)}),
        filter&&!shown.length&&h('p',null,'没有匹配的用途。'),
        ...shown.map(item=>h(CredentialRow,{key:item.slice(0,32),name:item.slice(33),scope,operation:item.slice(0,32),api,locked:disabled,remove:()=>change(item)})))
    }
    function profileFor(data,key){
      try{return (data?.accountProfiles??[]).map(x=>JSON.parse(x)).find(x=>x.key===key)}catch{return null}
    }
    function profileLabel(p){
      return p?(p.stale?'待复核':'上次核验')+' · '+p.displayName+' · '+p.subject+' · '+new Date(p.verifiedAt).toLocaleString():'尚无已核验的账号身份'
    }
    function profileOps(data,key,forget=false){
      const list=data?.accountProfiles??[]
      if(!profileFor(data,key))return []
      const next=list.flatMap(raw=>{const p=JSON.parse(raw);return p.key!==key?[raw]:forget?[]:[JSON.stringify({...p,stale:true})]})
      return [{op:'set',path:['accountProfiles'],value:next}]
    }
    function NpmIdentity({scope,locked}){
      const snap=scope.getSnapshot(),direct=snap.value?.npmIdentityDirect===true
      const [busy,setBusy]=useState(false),[message,setMessage]=useState('')
      const disabled=locked||busy||!snap.writable||!Number.isInteger(snap.revision)
      const profile=profileFor(snap.value,'npm:client')
      const [confirm,setConfirm]=useState(false)
      async function forget(){
        if(!confirm){setConfirm(true);return}
        setBusy(true)
        try{
          if(!await scope.mutate([...profileOps(snap.value,'npm:client',true),{op:'set',path:['npmIdentityDirect'],value:false}],snap.revision))throw Error()
          setMessage('已清除账号绑定并关闭直接引用。未退出 npm。')
        }catch{setMessage('未保存，请核对状态。')}finally{setConfirm(false);setBusy(false)}
      }
      async function change(on){
        if(disabled)return
        setBusy(true);setMessage('')
        try{
          if(!await scope.mutate([{op:'set',path:['npmIdentityDirect'],value:on}],snap.revision))throw Error()
          setMessage(on?'已允许直接检查。':'已关闭，每次检查需临时授权。')
        }catch{setMessage('未保存，请核对最新状态。')}finally{setBusy(false)}
      }
      return h('details',{style:card},h('summary',{style:summary},'npm · 本机登录（只读）'),
        h('p',null,profileLabel(profile)),
        h('p',null,'仅检查官方仓库登录。首次成功会保存公开账号名；发现换号时拦截。更换账号请先清除绑定。'),
        profile&&h(Button,{disabled,onClick:forget},confirm?'确认清除并关闭直接引用':'清除账号绑定'),
        confirm&&h(Button,{disabled,onClick:()=>setConfirm(false)},'取消'),
        h('span',null,'允许模型直接引用 '),h(Switch,{label:'允许模型直接引用 npm 登录检查',checked:direct,disabled,onChange:change}),
        h('div',{role:'status'},message))
    }
    const parsed=raw=>{try{const x=JSON.parse(raw);return x&&typeof x==='object'?x:null}catch{return null}}
    const modes={client:'客户端托管',shared:'共享凭据',independent:'独立认证',none:'无需账号'}
    function accountRows(data){
      const rows=[],manual=new Map((data.accountGroups??[]).map(parsed).filter(Boolean).map(x=>[x.key,x.name]))
      function add(key,platform,label,detail,profileKey,external=false){
        const p=profileKey&&profileFor(data,profileKey),alias=manual.get(key)
        const known=p&&!p.stale&&p.subject
        const heading=known?platform+' · '+p.subject:alias?platform+' · '+alias+'（手动）':'未关联账号'
        const group=known?JSON.stringify(['subject',platform,p.subject]):alias?JSON.stringify(['manual',platform,alias]):'unassigned'
        rows.push({key,platform,label,detail,group,heading,alias,external,profile:p,known:!!known})
      }
      if(data.gatewayNpm===true)add('npm:client','npm','npm 本机登录','客户端托管','npm:client')
      for(const slot of data.credentialSlots??[])if(slotRef(slot))add('local:'+slot,slot.split(':')[0],slot,'独立凭据',slotRef(slot))
      for(const slot of data.sharedSlots??[])if(slotRef(slot)){
        const linked=(data.sharedBindings??[]).filter(b=>b.endsWith(':'+slot)).map(b=>b.split(':')[0])
        add('shared:'+slot,slot.split(':')[0],slot,'共享凭据 · '+(linked.join(' / ')||'尚未关联模块'),slotRef(slot).replace('MNEMOS_SVC_','MNEMOS_SHARED_'))
      }
      for(const slot of data.operationSlots??[])add('op:'+slot.slice(0,32),'操作',slot.slice(33),'仅限已登记操作')
      for(const x of (data.integrationCards??[]).map(parsed).filter(Boolean))if(typeof x.id==='string'&&typeof x.label==='string'&&typeof x.platform==='string'&&Object.hasOwn(modes,x.mode)){
        add('external:'+x.id,x.platform,x.label,x.kind+' · '+modes[x.mode]+' · 仅登记，未接管执行',null,true)
        if(x.mode==='none')Object.assign(rows.at(-1),{heading:'无需账号',group:'none',known:true})
      }
      return rows
    }
    function GroupRow({row,disabled,save,groups,cards}){
      const [text,set]=useState(row.alias??'')
      const rest=groups.filter(x=>parsed(x)?.key!==row.key)
      const valid=/^[a-zA-Z0-9一-鿿 ._-]{0,32}$/.test(text)&&! /^(npm_|gh[pousr]_|sk-)/i.test(text.trim())
      const assign=()=>save({accountGroups:text.trim()?[...rest,JSON.stringify({key:row.key,name:text.trim()})]:rest})
      return h('div',{style:{...stack,gap:8,paddingBlock:12,borderTop:line}},h('strong',null,row.label),h('div',null,row.platform+' · '+row.detail),
        row.profile&&h('div',null,profileLabel(row.profile)),
        !row.known&&h('div',null,h(Input,{value:text,disabled,maxLength:32,placeholder:'同平台同名归组，留空取消',onChange:e=>set(e.target.value)}),
          h(Button,{disabled:disabled||!valid||text.trim()===(row.alias??''),onClick:assign},'保存分组')),
        row.external&&h(Button,{disabled,variant:'outline',onClick:()=>save({accountGroups:rest,integrationCards:cards.filter(x=>'external:'+parsed(x)?.id!==row.key)})},'移除登记'))
    }
    function Accounts({scope,locked}){
      const snap=scope.getSnapshot(),data=snap.value??{},cards=data.integrationCards??[],groups=data.accountGroups??[]
      const [busy,setBusy]=useState(false),[msg,setMsg]=useState('')
      const disabled=locked||busy||!snap.writable||!Number.isInteger(snap.revision)
      async function save(changes){
        if(disabled)return
        setBusy(true);setMsg('')
        try{
          const ops=Object.entries(changes).map(([key,value])=>({op:'set',path:[key],value}))
          if(!await scope.mutate(ops,snap.revision))throw Error()
          setMsg('已保存，仅改变显示与登记。')
        }catch{setMsg('保存失败，请检查最新状态。')}finally{setBusy(false)}
      }
      const by=new Map()
      for(const row of accountRows(data)){if(!by.has(row.group))by.set(row.group,[]);by.get(row.group).push(row)}
      return h('details',{style:card},h('summary',{style:summary},'账号分组 · 仅影响显示'),
        h('p',{style:noteStyle},'同平台且已核验的账号自动归组。手动分组不共享登录或权限，请勿填写密码或令牌。'),
        ...[...by].sort(([a],[b])=>Number(a==='unassigned')-Number(b==='unassigned')).map(([key,rows])=>h('details',{key,style:{borderTop:line}},
          h('summary',{style:summary},rows[0].heading+' · '+rows.length+' 项'),...rows.map(row=>h(GroupRow,{key:row.key+':'+(row.alias??''),row,disabled,save,groups,cards})))),
        h('div',{role:'status'},msg))
    }
    function NativeIdentities({scope,locked}){
      const snap=scope.getSnapshot(),data=snap.value??{},raw=data.nativeIdentities??[]
      const rows=raw.map(parsed),sets=parsed(data.toolsetDisplay)
      const [platform,setPlatform]=useState(''),[uid,setUid]=useState(''),[name,setName]=useState('')
      const [busy,setBusy]=useState(false),[msg,setMsg]=useState(''),[confirm,setConfirm]=useState('')
      const disabled=locked||busy||!snap.writable||!Number.isInteger(snap.revision)
      const platforms=Array.isArray(sets)?[...new Set(sets.map(x=>x?.platform).filter(x=>typeof x==='string'))]:[]
      async function save(next,removed){
        if(disabled)return
        setBusy(true);setMsg('')
        try{
          const ops=[{op:'set',path:['nativeIdentities'],value:next}]
          if(removed){
            const next=new Set()
            for(const grant of data.toolsetGrants??[]){
              const parts=grant.split(':')
              if(parts.at(-1)===removed){
                // Preserve previously enabled source availability without retaining the account ref.
                if(parts[0]==='allow'&&parts.length===4){next.add('available:'+parts[1]+':'+parts[2]);continue}
                if(parts[1]==='write')continue
                if((parts[1]==='module'&&parts.length===4)||(parts[1]==='tool'&&parts.length===6))continue
              }
              next.add(grant)
            }
            ops.push({op:'set',path:['toolsetGrants'],value:[...next]})
          }
          if(!await scope.mutate(ops,snap.revision))throw Error()
          setConfirm('');setUid('');setName('');setMsg(removed?'已移除并清理对应授权，原客户端未退出。':'已保存，登记不代表登录。')
        }catch{setMsg('未保存，请检查设置是否已更新。')}finally{setBusy(false)}
      }
      function register(){
        const site=platform.trim(),id=uid.trim(),label=name.trim()
        if(!/^[a-z][a-z0-9-]{0,39}$/.test(site)||!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(id)||
           !/^[a-zA-Z0-9一-鿿 _.()-]{1,48}$/.test(label)||[site,id,label].some(v=>/^(npm_|gh[pousr]_|sk-)/i.test(v)))return setMsg('请填写平台标识、公开 UID 和名称，不要填写密钥。')
        if(site==='bilibili'&&!/^[1-9][0-9]{0,16}$/.test(id))return setMsg('B 站 UID 只能填写有效的正整数。')
        const peers=rows.filter(r=>r?.platform===site)
        if(peers.length>=32||peers.some(x=>x.uid===id))return setMsg('该平台身份重复或已达上限。')
        if(!globalThis.crypto?.getRandomValues)return setMsg('安全随机源不可用，未登记。')
        const ref='id-'+Array.from(globalThis.crypto.getRandomValues(new Uint8Array(12)),v=>v.toString(16).padStart(2,'0')).join('')
        return save([...raw,JSON.stringify({platform:site,uid:id,name:label,ref,enabled:false})])
      }
      return h('section',{style:{...stack,gap:12},'aria-label':'原生账号身份'},
        h('div',null,h('h3',{style:title},'账号与工具授权'),h('p',{style:minor},'登录由原客户端管理。这里只登记公开身份，并选择该账号可用的模块和工具。')),
        ...rows.map((x,j)=>x&&h('div',{key:x.ref,style:{...card,background:'color-mix(in srgb, currentColor 2.5%, transparent)',gridTemplateColumns:'minmax(0,1fr) auto',alignItems:'center',columnGap:12,paddingBlock:14}},
          h('div',null,h('strong',{style:title},x.name),h('div',{style:minor},x.platform+' · UID '+x.uid),h('div',{style:minor},x.enabled?'身份已启用 · 使用时核验登录':'身份已关闭 · 已保留权限选择')),
          h(Switch,{label:'允许使用身份 '+x.name,checked:x.enabled===true,disabled,onChange:on=>save(raw.map((v,k)=>k===j?JSON.stringify({...x,enabled:on}):v))}),
          h(Toolsets,{scope,locked:disabled,profile:x,sets:directoryRows(data)}),
          h(Button,{variant:'ghost',size:'sm',style:{justifySelf:'start'},disabled,onClick:()=>confirm===x.ref?save(raw.filter((_,k)=>k!==j),x.ref):setConfirm(x.ref)},confirm===x.ref?'确认移除并撤权':'移除身份'))),
        h('details',{style:card,open:!rows.some(Boolean)},
          h('summary',{style:summary},'登记新身份'),
          h('div',{style:{...stack,gap:10,paddingBottom:14}},
            h('p',{style:minor},'选择平台或填写标识，再输入公开 UID 和显示名称。'),
        h('div',{style:{display:'flex',flexWrap:'wrap',gap:8}},...platforms.map(site=>h(Button,{key:site,disabled,variant:platform===site?'primary':'outline',size:'sm','aria-pressed':platform===site,onClick:()=>setPlatform(site)},site))),
        h(Input,{'aria-label':'平台标识',value:platform,placeholder:'平台标识，例如 douyin',disabled,maxLength:40,onChange:e=>setPlatform(e.target.value)}),
        h(Input,{'aria-label':'公开 UID',value:uid,placeholder:'公开 UID',disabled,maxLength:64,onChange:e=>setUid(e.target.value)}),
        h(Input,{'aria-label':'显示名称',value:name,placeholder:'显示名称',disabled,maxLength:48,onChange:e=>setName(e.target.value)}),
        h(Button,{disabled:disabled||!platform||!uid||!name||raw.length>=128,onClick:register},'登记身份'))),msg&&h('div',{role:'status'},msg))
    }
    function directoryRows(data){
      const rows=parsed(data.toolsetDisplay)
      return Array.isArray(rows)?rows.filter(s=>typeof s?.key==='string'&&typeof s.id==='string'&&typeof s.description==='string'&&(!s.platform||typeof s.platform==='string')&&(!s.uids||Array.isArray(s.uids))&&Array.isArray(s.tools)&&s.tools.every(t=>typeof t?.name==='string'&&typeof t.description==='string'&&(!t.links||Array.isArray(t.links)&&t.links.every(v=>typeof v?.id==='string'&&typeof v.label==='string'&&typeof v.alias==='string')))):[]
    }
    function permissionGroups(sets,data,profile){
      const grants=data.toolsetGrants??[],groups=new Map(),suffix=profile?':'+profile.ref:''
      for(const s of sets){
        if(s.write)continue
        if(profile&&(!s.platform||s.platform!==profile.platform||s.uids&&!s.uids.includes(profile.uid)))continue
        for(const t of s.tools){
          const id=s.key+':'+t.name
          const legacy=!(t.links?.length>1)&&(s.platform?profile?grants.includes('allow:'+id+suffix):grants.includes('available:'+id)||grants.some(k=>k.startsWith('allow:'+id+':id-')):
            grants.includes('allow:'+id)||grants.includes(s.key)&&grants.includes(id)&&data.toolsetImports?.includes(id)===true)
          for(const link of t.links?.length?t.links:[{id:s.id,label:s.description,alias:t.name}]){
            if(!groups.has(link.id))groups.set(link.id,{module:link.id,label:link.label,id:'module:'+link.id+suffix,rows:[]})
            groups.get(link.id).rows.push({label:t.description,hint:link.alias+' · '+s.id+':'+t.name,id:'tool:'+link.id+':'+id+suffix,legacy})
          }
        }
      }
      return [...groups.values()]
    }
    function Toolsets({scope,sets,locked,profile}){
      const snap=scope.getSnapshot(),data=snap.value??{},grants=data.toolsetGrants??[]
      const [busy,setBusy]=useState(false),[message,setMessage]=useState('')
      const disabled=locked||busy||!snap.writable||!Number.isInteger(snap.revision)
      const groups=permissionGroups(sets,data,profile)
      async function toggle(id,on){
        if(disabled)return
        setBusy(true);setMessage('')
        try{
          const next=grants.filter(k=>k!=='on:'+id&&k!=='off:'+id)
          next.push((on?'on:':'off:')+id)
          if(!await scope.mutate([{op:'set',path:['toolsetGrants'],value:next}],snap.revision))throw Error()
          setMessage('已保存。')
        }catch{setMessage('未保存，设置可能已更新，请重试。')}finally{setBusy(false)}
      }
      function control(id,label,legacy,hint){
        const checked=!grants.includes('off:'+id)&&(grants.includes('on:'+id)||legacy)
        return h('div',{key:id,style:{...row,...(/^(tool|write):/.test(id)?{borderTop:line}:{fontWeight:600})}},
          h('div',{style:{flex:1,minWidth:0}},label,hint&&h('div',{style:{...minor,fontWeight:400}},hint)),
          h(Switch,{label,checked,disabled,onChange:on=>toggle(id,on)}))
      }
      function writeSection(module){
        const source=sets.find(s=>s.write&&s.id===module+'-write'&&(!profile||s.platform===profile.platform))
        if(!source)return null
        const suffix=profile?':'+profile.ref:''
        return h('details',{key:'write-'+source.key,style:branch},
          h('summary',{style:{...summary,paddingBlock:6}},(profile?'写入操作 · 直接授权':'写入操作 · 全局可用')+' · '+source.tools.length+' 项'),
          h('p',{style:minor},profile?'关闭时需单次授权，开启后直接执行。外部模块禁用时，此处保留选择但不能执行。':'关闭后所有账号均不可使用。开启后仍按各账号的授权执行。'),
          ...source.tools.map(t=>{
            const key='write:'+module+':'+(t.key??source.key)+':'+t.name
            const blocked=profile&&grants.includes('off:'+key)
            return control(key+suffix,t.description,!profile,blocked?'外部模块已禁用 · '+t.name:t.name)
          }))
      }
      if(!groups.length)return profile?h('p',{style:{...full,...minor,marginBlock:12}},'尚无与该身份匹配的模块。'):null
      return h('div',{style:{...stack,gridColumn:'1 / -1',gap:profile?8:14,...(profile?{borderTop:line,marginBlock:12,paddingTop:4}:{})}},...groups.map(({module,label,id,rows})=>h('section',{key:id,'aria-label':label,style:profile?{borderBottom:line}:card},
        control(id,(profile?'允许此身份使用 · ':'启用模块 · ')+label,rows.some(t=>t.legacy),id.split(':')[1]),
        h('details',{style:branch},h('summary',{style:{...summary,paddingBlock:6}},'只读工具 · '+rows.length+' 项'),
          ...rows.map(t=>control(t.id,t.label,t.legacy,t.hint))),writeSection(module))),message&&h('div',{role:'status'},message))
    }
    function GitHub({scope,locked,global=false}){
      const snap=scope.getSnapshot(),data=snap.value??{},dir=parsed(data.githubDirectory)
      const [busy,setBusy]=useState(false),[msg,setMsg]=useState(''),[query,setQuery]=useState('')
      const disabled=locked||busy||!snap.writable||!Number.isInteger(snap.revision)
      const grants=data.githubGrants??[],base='gh:'+dir?.account+':'
      const catalog=Array.isArray(dir?.catalog)?dir.catalog:[],repos=Array.isArray(dir?.repos)?dir.repos:[]
      const names=['','只读','协作','开发','维护']
      async function save(key,value){
        if(disabled)return
        setBusy(true);setMsg('')
        try{if(!await scope.mutate([{op:'set',path:[key],value}],snap.revision))throw Error()}
        catch{setMsg('未保存，设置已变化。')}finally{setBusy(false)}
      }
      const set=(id,on)=>save('githubGrants',on?[...new Set([...grants,id])]:grants.filter(x=>x!==id))
      const toggle=(id,label,checked,fn,note)=>h('div',{key:id,style:{...row,borderTop:line}},h('div',{style:{flex:1,minWidth:0}},label,note&&h('div',{style:minor},note)),h(Switch,{label,disabled,checked,onChange:fn}))
      function panel(prefix){
        return names.slice(1).map((name,i)=>{
          const items=catalog.filter(x=>x.level===i+1)
          return h('details',{key:name,style:branch},h('summary',{style:summary},name+'操作 · '+items.length+' 项'),...items.map(t=>{
            const off='off:'+t.tool,id=prefix+t.tool
            return global?toggle(off,t.description,!grants.includes(off),v=>set(off,!v),t.tool):toggle(id,t.description,grants.includes(id),v=>set(id,v),grants.includes(off)?'外部模块已禁用':t.tool)
          }))
        })
      }
      if(global)return h('section',{style:card},toggle('github','启用 GitHub',data.githubEnabled===true,v=>save('githubEnabled',v),'关闭后禁止所有仓库操作。开启后仍需按仓库授权。'),...panel(''),msg)
      const sync=extra=>save('githubSync',Date.now()+'|'+extra)
      function repoCard(r){
        const prefix=base+r.id+':'+r.name+':',key=prefix+'enabled'
        const picked=catalog.filter(t=>grants.includes(prefix+t.tool)).length
        function template(level){
          const next=grants.filter(x=>!x.startsWith(prefix)||x===key)
          for(const t of catalog)if(t.level<=level)next.push(prefix+t.tool)
          return save('githubGrants',next)
        }
        return h('details',{style:{borderTop:line},key:key},h('summary',{style:summary},r.name+' · '+(r.private?'私有':'公开')+' · '+(grants.includes(key)?'启用':'关闭')+' · 直接 '+picked+' 项'),
          toggle(key,'允许访问此仓库',grants.includes(key),v=>set(key,v),r.archived?'已归档，禁止写入':r.push?'当前账号有推送权限':'当前账号无推送权限'),
          h('p',{style:noteStyle},'模板替换本仓库的直接授权，包含前面各档。不改变仓库开关。可再逐项调整。'),
          h('div',{style:{display:'flex',flexWrap:'wrap',gap:8,marginBottom:12}},...names.map((n,i)=>h(Button,{key:i,disabled,variant:'outline',size:'sm',onClick:()=>template(i)},n||'清空直接授权'))),
          ...panel(prefix))
      }
      return h('section',{style:card},header('GitHub · 仓库授权','仅管理 Mnemos 的 GitHub 工具，不更改远端权限。新仓库默认禁止。'),
        dir?.account&&toggle(base+'enabled',dir.login,grants.includes(base+'enabled'),v=>set(base+'enabled',v),data.githubEnabled?'仓库开启后，单项关闭需申请，开启可直接执行。':'请先在外部模块启用 GitHub。'),
        h('div',{style:{...row,flexWrap:'wrap'}},h(Button,{disabled,onClick:()=>sync('')},'同步仓库'),
          h(Input,{disabled,value:query,placeholder:'筛选或填 owner/repo',onChange:e=>setQuery(e.target.value)}),
          h(Button,{disabled:disabled||!/^[-a-z0-9]+\/[a-z0-9_.-]+$/i.test(query.trim()),onClick:()=>sync(query.trim())},'添加指定仓库')),
        h('p',{role:'status',style:noteStyle},msg||(data.githubSync?'正在同步…':data.githubStatus||'等待原生客户端同步')),
        ...repos.filter(r=>r.name.toLowerCase().includes(query.trim().toLowerCase())).map(repoCard))
    }
    function VaultPage(props){
      const state=props.useMnemosForm(s=>s)
      const common={scope:props.scope,api:props.api,locked:!state.writable||state.saving}
      if(!state.available)return h('p',null,'凭据目录暂不可用。')
      const data=props.scope?.getSnapshot?.()?.value??{}
      const count=(data.operationSlots?.length??0)+(data.sharedSlots?.length??0)+(data.credentialSlots?.length??0)
      return h('div',{style:stack},
        intro('账号权限与「外部模块」中的开关同时生效。','开关即时保存'),
        h(NativeIdentities,{...common,key:'native-identities'}),
        data.githubDirectory&&h(GitHub,{...common,key:'github'}),
        h(Accounts,{...common,key:'accounts'}),
        data.gatewayNpm===true&&h(NpmIdentity,{...common,key:'npm-login'}),
        h('details',{key:'advanced',style:card},
          h('summary',{style:summary},'高级 · 手动凭据管理'+(count?' · '+count+' 个条目':'')),
          h('p',{style:noteStyle},'仅用于需要 DSH 保管凭据的服务。B 站和 Ollama 无需在此配置。凭据更改单独保存。'),
          h('details',{style:{borderTop:line},key:'operations'},h('summary',{style:summary},'操作凭据 · '+(data.operationSlots?.length??0)),h(Operations,common)),
          h('details',{style:{borderTop:line},key:'shared'},h('summary',{style:summary},'共享凭据 · '+(data.sharedSlots?.length??0)),h(SharedCenter,{...common,modules:props.modules})),
          h('details',{style:{borderTop:line},key:'vault'},h('summary',{style:summary},'独立凭据 · '+(data.credentialSlots?.length??0)),h(Credentials,common))))
    }
    function SharedCenter({scope,api,locked,modules=[]}) {
      const snap=scope.getSnapshot(),s=snap.value??{}
      const slots=s.sharedSlots??[],links=s.sharedBindings??[],rules=s.sharedRules??[],off=s.sharedDisabled??[]
      const [draft,setDraft]=useState(''),[busy,setBusy]=useState(false),[msg,setMsg]=useState('')
      const disabled=locked||busy||!snap.writable||!Number.isInteger(snap.revision)
      if(!Array.isArray(slots)||slots.some(n=>!slotRef(n))||new Set(slots).size!==slots.length)return h('p',null,'共享目录异常，已停止编辑。')
      async function save(changes){
        if(disabled)return false
        setBusy(true);setMsg('')
        try{
          const ops=Object.entries(changes).map(([key,value])=>({op:'set',path:[key],value}))
          if(!await scope.mutate(ops,snap.revision))throw Error()
          setMsg('已保存。');return true
        }catch{setMsg('变更未确认，请核对最新状态。');return false}finally{setBusy(false)}
      }
      const matches=(link,n)=>link.endsWith(':'+n)
      const unlinkAll=(n,next)=>save({sharedBindings:links.filter(b=>!matches(b,n)),
        ...Object.fromEntries(profileOps(s,slotRef(n).replace('MNEMOS_SVC_','MNEMOS_SHARED_'),!!next).map(op=>[op.path[0],op.value])),
        sharedRules:rules.filter(r=>r.split(':').slice(1,3).join(':')!==n),
        sharedDisabled:off.filter(x=>x!==n),...(next?{sharedSlots:next}:{})})
      function binding(n,id){
        const key=id+':'+n,attached=links.includes(key),mod=modules.find(m=>m.id===id&&m.type===n.split(':')[0])
        const collision=s.credentialSlots?.includes(id+':'+n.split(':')[1])
        const change=()=>save({sharedBindings:attached?links.filter(x=>x!==key):[...links,key],sharedRules:rules.filter(r=>!r.startsWith(key+':'))})
        return h('div',{key,style:{marginBlock:10}},
          h('span',null,id+' ↔ '+n+' · '+(!mod?'模块未加载':collision?'与旧账号重名':attached?'已绑定':'未绑定')),
          h(Button,{variant:'outline',size:'sm',disabled:disabled||(!attached&&(!mod||collision||off.includes(n))),onClick:change},attached?'解除绑定':'绑定'),
          attached&&mod&&h('details',null,h('summary',null,'默认账号与工具权限'),
            h(Permissions,{key,name:key,scope,shared:true,tools:mod.tools,locked:disabled||off.includes(n)})))
      }
      const settings=n=>{
        const ids=[...new Set([...modules.filter(m=>n.startsWith(m.type+':')).map(m=>m.id),...links.filter(b=>matches(b,n)).map(b=>b.split(':')[0])])]
        return h('div',null,h('div',null,'所有绑定共用此开关 ',h(Switch,{label:'启用 '+n,checked:!off.includes(n),disabled,
          onChange:on=>save({sharedDisabled:on?off.filter(x=>x!==n):[...off,n]})})),
          ids.length?ids.map(id=>binding(n,id)):h('p',null,'无兼容模块。凭据可独立保存。'))
      }
      return h('div',null,
        h('p',null,'使用公开的 类型:名称，例如 media:main。请勿在名称里填写密钥。新绑定默认拒绝。'),
        h(Input,{'aria-label':'共享凭据名称',placeholder:'media:main',value:draft,maxLength:61,disabled,onChange:e=>setDraft(e.target.value)}),
        h(Button,{disabled:disabled||!slotRef(draft)||slots.includes(draft)||slots.length>=32,onClick:async()=>{if(await unlinkAll(draft,[...slots,draft]))setDraft('')}},'新建共享条目'),
        h('div',{role:'status'},msg),
        h('h4',null,'按模块管理'),
        modules.length?modules.map(m=>h('details',{key:m.id},h('summary',null,m.id+' · '+m.type+(m.enabled?'':' · 已停用')),
          slots.some(n=>n.startsWith(m.type+':'))?slots.filter(n=>n.startsWith(m.type+':')).map(n=>binding(n,m.id)):h('p',null,'尚无匹配类型的凭据。'))):h('p',null,'当前没有声明共享类型的模块。'),
        h('h4',null,'按凭据管理'),
        ...slots.map(n=>h(CredentialRow,{key:n,name:n,scope,api,locked:disabled,shared:true,settings:settings(n),
          affected:links.filter(b=>matches(b,n)).map(b=>b.split(':')[0]),remove:()=>unlinkAll(n,slots.filter(x=>x!==n)),clearRules:()=>unlinkAll(n)})))
    }
    function Permissions({name,scope,locked,shared=false,tools=[]}) {
      const path=shared?'sharedRules':'credentialRules'
      const snap=scope.getSnapshot(),rules=snap.value?.[path]??[]
      const [tool,setTool]=useState(''),[message,setMessage]=useState(''),[busy,setBusy]=useState(false)
      const prefix=name+':',service=name.split(':')[0]
      if(!Array.isArray(rules)||rules.some(r=>typeof r!=='string'))return h('p',null,'权限数据异常，停止编辑。')
      const own=rules.filter(r=>r.startsWith(prefix)),off=own.includes(prefix+'off')
      const disabled=locked||busy||!snap.writable||!Number.isInteger(snap.revision)
      async function save(next,select=false){
        if(disabled)return
        setBusy(true);setMessage('')
        try{
          const ops=[{op:'set',path:[path],value:next}]
          if(select){
            const other=shared?'credentialRules':'sharedRules'
            const old=snap.value?.[other]??[]
            const keep=old.filter(r=>!(r.startsWith(service+':')&&r.endsWith(':default')&&r.split(':').length===(shared?3:4)))
            if(keep.length!==old.length)ops.push({op:'set',path:[other],value:keep})
          }
          if(!await scope.mutate(ops,snap.revision))throw Error()
          setMessage('权限已保存。');setTool('')
        }catch{setMessage('权限未保存，请核对最新设置。')}finally{setBusy(false)}
      }
      const rowStyle={display:'flex',gap:8,flexWrap:'wrap',alignItems:'center',marginBlock:8}
      const toggle=(label,checked,onChange)=>h('div',{style:rowStyle},h(Switch,{label,checked,disabled,onChange}),label)
      const names=shared?tools.map(t=>[t,t]):
        [...new Set(own.map(r=>r.split(':')[3]).filter(Boolean))].map(t=>[t,t])
      const options=[['allow','允许'],['ask','每次询问'],['deny','拒绝']]
      const setMode=(key,mode)=>{
        const next=rules.filter(r=>!options.some(([v])=>r===prefix+v+':'+key))
        if(mode)next.push(prefix+mode+':'+key)
        return save(next)
      }
      const valid=/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(tool)&&!names.some(([t])=>t===tool)
      return h('div',null,
        toggle(shared?'启用此绑定':'启用此凭证',!off,on=>save(on?rules.filter(r=>r!==prefix+'off'):[...rules,prefix+'off'])),
        toggle('作为该服务默认账号',own.includes(prefix+'default'),on=>{
          const next=rules.filter(r=>!(r.startsWith(service+':')&&r.endsWith(':default')&&r.split(':').length===(shared?4:3)))
          return save(on?[...next,prefix+'default']:next,on)
        }),
        h('p',null,'未指定的工具默认拒绝。仅对已声明宿主凭证支持的插件生效。'),
        h('p',null,'修改立即保存。每次询问仅放行一次，宿主禁止审批时拒绝。'),
        ...names.map(([key,label])=>{
          const mode=options.find(([m])=>own.includes(prefix+m+':'+key))?.[0]??'deny'
          return h('div',{key,style:rowStyle},h('span',{style:{flex:1,overflowWrap:'anywhere'}},label),
            ...options.map(([m,text])=>h(Button,{key:m,variant:m===mode?'primary':'outline',size:'sm','aria-pressed':m===mode,disabled:disabled||off||mode===m,onClick:()=>setMode(key,m)},text)),
            !shared&&h(Button,{disabled,onClick:()=>setMode(key,null)},'移除规则'))
        }),
        !shared&&h('div',{style:rowStyle},h(Input,{value:tool,placeholder:'只读工具 ID','aria-label':'只读工具 ID',disabled:disabled||off,maxLength:64,onChange:e=>setTool(e.target.value)}),
          h(Button,{disabled:disabled||off||!valid,onClick:()=>setMode(tool,'deny')},'添加规则')),
        h('div',{role:'status'},message))
    }
    function CredentialRow({name,operation,api,scope,locked,remove,clearRules,shared=false,settings,affected=[]}) {
      const ref=operation?'MNEMOS_OP_'+operation.toUpperCase():shared?slotRef(name).replace('MNEMOS_SVC_','MNEMOS_SHARED_'):slotRef(name)
      const [value,setValue]=useState(''),[info,setInfo]=useState(null),[busy,setBusy]=useState(false)
      const [confirm,setConfirm]=useState(''),[message,setMessage]=useState('')
      const seq=useRef(0),active=useRef(false)
      const direct=()=>scope?.getSnapshot()?.value?.operationDirect??[]
      async function setDirect(on,reset=false){
        if(!operation||locked||(!reset&&(active.current||(on&&(!info?.local||!info.configured))||value||confirm)))return false
        const snap=scope.getSnapshot()
        if(!snap.writable||!Number.isInteger(snap.revision)||!snap.value?.operationSlots?.includes(operation+':'+name))return false
        if(!reset){active.current=true;setBusy(true);setMessage('')}
        try{
          const ids=snap.value.operationDirect??[]
          if(!on&&!ids.includes(operation))return true
          const next=ids.filter(x=>x!==operation);if(on)next.push(operation)
          if(!await scope.mutate([{op:'set',path:['operationDirect'],value:next}],snap.revision))throw Error()
          if(!reset)setMessage(on?'已开启直接引用。':'已关闭，每次需临时授权。')
          return true
        }catch{setMessage('引用权限未保存，请核对最新状态。');return false}
        finally{if(!reset){active.current=false;setBusy(false)}}
      }
      async function refresh(){
        const id=++seq.current
        try{
          const res=await api.describe([ref]);const row=res?.ok&&res.value?.[ref]
          if(!row||typeof row.configured!=='boolean')throw Error()
          const view={configured:row.configured,writable:row.writable===true,local:row.source==='file'}
          if(id===seq.current)setInfo(view)
          return view
        }catch{if(id===seq.current)setInfo(null);return null}
      }
      useEffect(()=>{void refresh();return ()=>{seq.current++}},[ref])
      const disabled=busy||locked||!info?.writable
      async function commit(op){
        if(disabled||active.current||!ref)return
        if(op==='set'&&!value.trim())return
        if(op==='unset'&&(!info.local||!info.configured))return
        if((op==='unset'||info.configured||affected.length)&&confirm!==op){setConfirm(op);return}
        active.current=true;setBusy(true);setConfirm('');setMessage('');setValue('')
        try{
          const latest=await refresh()
          if(!latest?.writable||latest.configured!==info.configured||latest.local!==info.local){setMessage('凭据状态已变，请重新确认。');return}
          if(operation&&!await setDirect(false,true)){setMessage('无法撤销直接引用，已取消操作。');return}
          if(shared&&op==='set'){
            const current=scope.getSnapshot(),ops=profileOps(current.value,ref)
            if(ops.length&&!await scope.mutate(ops,current.revision))throw Error()
          }
          if(!operation&&(!shared||op==='unset')&&!await clearRules()){setMessage('未清除旧授权，已取消操作。');return}
          const res=op==='unset'?await api.unset(ref):await api.set(ref,value)
          if(!res?.ok)throw Error()
          const next=await refresh()
          if(!next){setMessage('宿主已受理，状态待刷新。');return}
          if(op==='unset')setMessage(next.configured?'删除后仍有其他来源或新值生效。':'已删除本地凭据。')
          else setMessage(next.configured?'已保存，未验证登录状态。':'保存后未检测到配置。')
        }catch{setMessage('操作未确认，请刷新状态后再试。');await refresh()}
        finally{active.current=false;setBusy(false)}
      }
      const status=!info?'状态未确认':!info.configured?'未配置':info.local?'宿主已保存':'其他来源生效'
      return h('details',{onToggle:e=>{if(!e.currentTarget.open){setValue('');setConfirm('')}}},
        h('summary',null,name+' · '+status),
        !operation&&h('p',null,profileLabel(profileFor(scope?.getSnapshot()?.value,ref))),
        h(SettingsSecretField,{id:ref,label:'已有凭据',hint:operation?'由宿主保管，不回显。更换或删除前自动关闭直接引用。':shared?'覆盖后保留全部绑定及权限。删除前会先解除所有绑定。':'不回显。保存或删除前清除本条默认账号和权限；写入失败也不会恢复旧授权。',text:value,configured:!!info?.configured,stateLabel:status,disabled,onEdit:v=>{setValue(v);setConfirm('')}}),
        h(Button,{variant:'primary',disabled:disabled||!value.trim(),onClick:()=>commit('set')},confirm==='set'?(info?.configured?'确认覆盖':'确认启用绑定'):'保存凭据'),
        h(Button,{disabled:busy,onClick:()=>{setConfirm('');void refresh()}},'刷新状态'),
        info?.local&&info.configured&&h(Button,{disabled,onClick:()=>commit('unset')},confirm==='unset'?'确认删除本地凭据':'删除凭据'),
        confirm&&h(Button,{onClick:()=>setConfirm('')},'取消'),
        shared&&confirm&&h('p',null,'影响模块：'+(affected.join('、')||'无')+'。删除失败也不会自动恢复授权。'),
        confirm==='unset'&&h('p',null,'只删除宿主保存的值，不撤销平台授权；环境配置可能重新生效。'),
        info&&!info.configured&&h(Button,{disabled:busy||locked,onClick:remove},'移除空条目'),
        operation&&h('p',null,'允许模型直接引用 · 关闭后每次需临时授权。开启不代表批准执行。'),
        operation&&h(Switch,{label:'允许模型直接引用',checked:direct().includes(operation),disabled:locked||busy||!!value||!!confirm||(!direct().includes(operation)&&(!info?.configured||!info?.local)),onChange:on=>setDirect(on)}),
        operation?null:shared?settings:info?.configured&&!/^(bilibili|ollama):/.test(name)&&h(Permissions,{name,scope,locked:locked||busy}),
        h('div',{role:'status'},message))
    }
    function Credentials({scope,api,locked}) {
      const [name,setName]=useState(''),[msg,setMsg]=useState(''),[busy,setBusy]=useState(false)
      const snap=scope.getSnapshot(),names=snap.value?.credentialSlots??[]
      if(!Array.isArray(names)||names.length>32||names.some(n=>!slotRef(n))||new Set(names).size!==names.length)return h('p',null,'凭据目录异常，已停止编辑。')
      async function update(next,clear){
        if(busy||locked||!Number.isInteger(snap.revision))return
        setBusy(true);setMsg('')
        try{
          const ops=[]
          ops.push(...profileOps(snap.value,slotRef(clear),!!next))
          if(next)ops.push({op:'set',path:['credentialSlots'],value:next})
          const rules=snap.value?.credentialRules??[]
          const keep=/^(bilibili|ollama):/.test(clear)?rules:rules.filter(r=>!r.startsWith(clear+':'))
          if(keep.length!==rules.length)ops.push({op:'set',path:['credentialRules'],value:keep})
          if(ops.length&&!await scope.mutate(ops,snap.revision))throw Error()
          setName('')
          return true
        }catch{setMsg('目录未保存，请核对最新状态。')}finally{setBusy(false)}
      }
      return h('div',null,
        h('p',null,'仅限适配宿主凭证的插件。B 站、Ollama 不使用此类条目。名称公开，仅填服务:用途，例如 translate:primary。'),
        h(Input,{'aria-label':'新凭据条目',placeholder:'translate:primary',value:name,disabled:locked||busy,maxLength:61,onChange:e=>setName(e.target.value)}),
        h(Button,{disabled:locked||busy||names.length>=32||!slotRef(name)||/^(bilibili|ollama):/.test(name)||names.includes(name),onClick:()=>update([...names,name],name)},'添加空条目'),
        h('div',{role:'status'},msg),
        ...names.map(n=>h(CredentialRow,{key:n,name:n,api,scope,locked:locked||busy,clearRules:()=>update(null,n),remove:()=>update(names.filter(x=>x!==n),n)})))
    }
    function ExternalPage(props){
      const state=props.useMnemosForm(s=>s)
      const [busy,setBusy]=useState(false),[msg,setMsg]=useState('')
      const snap=props.scope?.getSnapshot?.(),data=snap?.value??{},sets=directoryRows(data)
      const disabled=busy||!state.writable||!snap?.writable||!Number.isInteger(snap?.revision)
      async function change(key,on){
        if(disabled)return
        setBusy(true);setMsg('')
        try{
          if(!await props.scope.mutate([{op:'set',path:[key],value:on}],snap.revision))throw Error()
          setMsg('已保存。')
        }catch{setMsg('未保存，请核对最新状态。')}finally{setBusy(false)}
      }
      const controls=props.entries.map(([,key,label,hint])=>h('div',{key,style:{...row,...(key==='externalModulesEnabled'?{fontWeight:650}:key==='allow_ollama'?{fontWeight:600}:{borderTop:line})}},
        h('div',{style:{flex:1}},label,h('div',{style:{...minor,fontWeight:400}},hint)),
        h(Switch,{label,disabled,checked:data[key]??(state.values[key]?.text==='true'),onChange:on=>change(key,on)})))
      return h('div',{style:stack},intro('这里控制工具是否可用。账号权限请到「身份与授权」设置。','即时保存'),
        h('section',{style:{...card,background:'color-mix(in srgb, currentColor 4%, transparent)'},'aria-label':'外部模块总开关'},controls[0],msg&&h('div',{role:'status',style:noteStyle},msg)),
        data.gatewayOllama===true&&h('section',{style:card,'aria-label':'Ollama 模块'},controls[1],h('details',{style:branch},h('summary',{style:{...summary,paddingBlock:6}},'工具权限 · '+(controls.length-2)+' 项'),...controls.slice(2))),
        !sets.length&&!data.githubDirectory&&!data.gatewayOllama&&h('p',{style:minor},'尚未接入外部工具。请先按网关指南配置受信来源，再在这里管理权限。'),
        data.githubDirectory&&h(GitHub,{global:true,scope:props.scope,locked:disabled}),
        sets.length>0&&h(Toolsets,{key:'toolsets',sets,scope:props.scope,locked:disabled}))
    }
    function Page(props) {
      const state = props.useMnemosForm(s => s)
      const disabled = !state.writable || state.saving
      const sections=new Map()
      for (const [section,key,label,hint,kind] of props.entries) {
        if(!sections.has(section))sections.set(section,[])
        const rows=sections.get(section)
        const field = state.values[key]
        const reset = () => props.resetField(key)
        if (kind !== 'bool') {
          rows.push(h(SettingsValueField,{key,id:'mnemos-'+key,label,hint,disabled,...field,numeric:kind!=='text',
            overriddenLabel:'已覆盖',resetLabel:'恢复默认',invalidLabel:'请输入不小于 '+kind+' 的整数',
            onEdit:text=>props.edit(key,text),onReset:reset}))
          continue
        }
        rows.push(h('div',{key,style:{display:'flex',alignItems:'center',gap:12}},
          h('div',{style:{flex:1}},label,h('div',{id:'hint-'+key,style:{opacity:0.78,fontSize:13}},hint)),
          field.overridden && h(Button,{variant:'ghost',size:'sm',disabled,onClick:reset},'恢复默认'),
          h(Switch,{label,describedBy:'hint-'+key,checked:field.text==='true',disabled,onChange:v=>props.edit(key,String(v))})))
      }
      return h(SettingsForm,{labels,state,onSave:props.save,onDiscard:props.discard},
        h('div',{style:stack},intro('修改后需保存才会生效。','手动保存'),
          ...[...sections].map(([name,items])=>h('section',{key:name,style:card,'aria-label':name},header(name),
            ...items.map((field,i)=>h('div',{key:i,style:{borderTop:line,paddingBlock:14,minWidth:0}},field))))))
    }
    return {inject:['slots','configForms','remote','remote.credentials'], apply(ctx) {
      const ids=['dsh-mnemos','include:dsh-mnemos']
      ctx.effect(()=>ctx.configForms.whileServed(ids, served=>{
        const ns=ids.find(id=>served.has(id))
        const scope=ctx.configForms.get(ns)
        const schema=ctx.configForms.describe?.().getSnapshot().view?.namespaces.find(v=>v.ns===ns)?.schema
        const modules=Object.values(schema?.refs??{}).find(n=>Array.isArray(n.meta?.mnemosModules))?.meta.mnemosModules??[]
        function mount(id,label,order,external,vault=false){
          const entries=vault?[]:fields.filter(([,key])=>(key==='externalModulesEnabled'||key.startsWith('allow_'))===external)
          const form=new SettingsFormModel(scope,entries.map(spec))
          const store=form.bind(()=>({...form.shell(),revision:scope?.getSnapshot?.().revision,values:Object.fromEntries(entries.map(([,key])=>[key,form.field(key)]))}))
          const off=ctx.slots.inject('settings.section',()=>ctx.slots.register({
            name:'settings.section',id,order,label,
            inject:()=>({hooks:{mnemosForm:store},...form.actions()}),
          },props=>h(vault?VaultPage:external?ExternalPage:Page,{...props,modules,entries,external,scope,api:ctx.remote.credentials})))
          return ()=>{off();form.dispose()}
        }
        const main=mount('mnemos','Mnemos',65,false)
        const external=mount('mnemos-external','外部模块',66,true)
        const vault=mount('mnemos-credentials','身份与授权',67,false,true)
        return ()=>{vault();external();main()}
      }),'Mnemos: native settings')
    }}
  },
})
