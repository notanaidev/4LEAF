/* Database setup (follows, bookmarks, reports, blocks, rate limits): see myfyp-migration.sql */

const SUPABASE_URL = "https://vnserqkirzpuxnnqmouc.supabase.co";
const SUPABASE_KEY = "sb_publishable_kkCG90DbyPug8iFlqDapfA_gbv92MMR";
const BUCKET = "mytube-media";
// Cloudinary account that stores and serves the videos.
const CLOUDINARY_CLOUD = "vfengiep";
const MAX_SIZE = 1024 * 1024 * 1024;
const PAGE_SIZE = 10;

const db = window.supabase ? window.supabase.createClient(SUPABASE_URL, SUPABASE_KEY) : null;

let currentUser = null;
let allVideos = [], pendingWatch = null;
let creatingAccount = false;
let observer = null;
let soundOn = false;
const liked = new Set();
const saved = new Set();
const following = new Set();
const blocked = new Set();
let stats = {}, profiles = {}, lastUid = null, commentVideo = null;
let avatarBlob = null, avatarBlobURL = null;
let activeVideo = null, activeId = null;
let tapTimer = null, lastTapTime = 0;
let pressTimer = null, pressSpeedup = false, suppressNextClick = false;
let feedMode = "foryou";
let pageOffset = 0, hasMore = true, loadingMore = false;
let commentChannel = null;
let videoChannel = null;
const pendingLiveVideos = new Map();
let reportTarget = null;
let lastFocus = null;

const $ = id => document.getElementById(id);
const fmt = n => n>=1e6?(n/1e6).toFixed(n>=1e7?0:1).replace(/\.0$/,"")+"M":n>=1e3?(n/1e3).toFixed(n>=1e4?0:1).replace(/\.0$/,"")+"K":String(n);
const icon = name => `<svg class="i"><use href="#i-${name}"/></svg>`;
const buzz = ms => { try{ if(navigator.vibrate) navigator.vibrate(ms); }catch{} };
const sectionsOf = id => document.querySelectorAll(`.short[data-id="${CSS.escape(String(id))}"]`);

function escapeHTML(value=""){
  return String(value).replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"})[c]);
}
function formatDate(d){return new Date(d).toLocaleDateString(undefined,{month:"short",day:"numeric",year:"numeric"});}
function timeAgo(d){
  const s=Math.max(1,(Date.now()-new Date(d))/1000);
  if(s<60)return "just now";
  const m=s/60;if(m<60)return Math.floor(m)+"m ago";
  const h=m/60;if(h<24)return Math.floor(h)+"h ago";
  const days=h/24;if(days<7)return Math.floor(days)+"d ago";
  return formatDate(d);
}

// ---------- Modals (focus-managed) ----------
document.querySelectorAll(".overlay .dialog").forEach(d=>{d.setAttribute("aria-modal","true");d.tabIndex=-1;});
function openModal(id){
  const el=$(id);
  if(!document.querySelector(".overlay.open"))lastFocus=document.activeElement;
  el.classList.add("open");
  if(el.classList.contains("side-panel")){
    document.querySelectorAll(".side-panel.open").forEach(o=>{if(o!==el)closeModal(o.id);}); // one panel at a time
    document.body.classList.add("panel-open");
  }
  setTimeout(()=>{
    if(!el.classList.contains("open")||el.contains(document.activeElement))return;
    const target=el.querySelector("input:not([type=file]):not([type=radio]):not([hidden]),textarea")||el.querySelector(".dialog-close")||el.querySelector(".dialog");
    if(target)target.focus({preventScroll:true});
  },60);
}
function closeModal(id){
  const el=$(id);
  const wasOpen=el.classList.contains("open");
  if(id==="avatarCropModal")discardAvatarCrop();
  el.classList.remove("open");
  if(el.classList.contains("side-panel")&&!document.querySelector(".side-panel.open"))document.body.classList.remove("panel-open");
  if(id==="commentsModal"&&commentChannel&&db){db.removeChannel(commentChannel);commentChannel=null;}
  if(id==="soundModal")stopSoundPreview();
  if(wasOpen&&!document.querySelector(".overlay.open")&&lastFocus&&lastFocus.focus&&document.contains(lastFocus)){
    try{lastFocus.focus({preventScroll:true});}catch{}
  }
}
let toastTimer;
function toast(text){
  const t=$("toast");t.textContent=text;t.classList.add("show");
  clearTimeout(toastTimer);toastTimer=setTimeout(()=>t.classList.remove("show"),2400);
}
function setMessage(id,text,type=""){
  const el=$(id);el.textContent=text;el.className="message"+(type?" "+type:"");
}
function setBusy(btn,on){btn.classList.toggle("busy",on);btn.disabled=on;}
// Videos live on Cloudinary; storage_path is "<user id>/<uuid>.<ext>". Covers are cut from the first frame.
const CLD=`https://res.cloudinary.com/${CLOUDINARY_CLOUD}/video/upload`;
// Streaming copy built by Cloudinary at upload (see media-upload); same transformation string.
const STREAM="c_limit,w_1280,h_1280,q_auto,vc_h264";
// Lighter copy (720px, about half the size) for slow devices and connections; also built at upload (see media-upload).
const LITE="c_limit,w_720,h_720,q_auto:eco,vc_h264";
// Lite when the device says it's weak or saving data, or after this device stalled recently (remembered for a day).
const LITE_KEY="4leaf_lite_until";
let liteMode=(()=>{
  const c=navigator.connection;
  if(c?.saveData||/(^|-)2g|3g/.test(c?.effectiveType||"")||(navigator.deviceMemory&&navigator.deviceMemory<=2))return true;
  try{return Number(localStorage.getItem(LITE_KEY))>Date.now();}catch{return false;}
})();
// Source videos of reused sounds, by id (null once a source is gone).
const soundSources={};
function videoURL(v,q=liteMode?LITE:STREAM){
  const path=v.storage_path.replace(/\.[^.]+$/,".mp4"),src=v.sound_id&&soundSources[v.sound_id];
  // A reused sound: drop the video's own audio and lay the source video's audio over it (pre-built by media-upload).
  if(src)return `${CLD}/${q}/ac_none/l_audio:${src.storage_path.replace(/\.[^.]+$/,"").replace("/",":")}/fl_layer_apply/${path}`;
  return `${CLD}/${q}/${path}`;
}
// Switch the rest of the feed to the lighter copy after repeated stalls on this device.
let stalls=0;
function noteStall(){
  if(liteMode||++stalls<2)return;
  liteMode=true;
  try{localStorage.setItem(LITE_KEY,String(Date.now()+864e5));}catch{}
  document.querySelectorAll("#feed .short").forEach(sec=>{
    const v=allVideos.find(x=>String(x.id)===sec.dataset.id),el=sec.querySelector("video");
    if(v&&el&&!el.getAttribute("src"))el.dataset.src=videoURL(v); // videos already loading keep going
  });
}
function posterURL(v){return `${CLD}/so_0,w_720,c_limit,q_auto,f_auto/${v.storage_path.replace(/\.[^.]+$/,".jpg")}`;}

// Queries that hide soft-deleted videos (falls back if the column hasn't been migrated yet)
async function liveVideos(build,finish=q=>q){
  let res=await finish(build().is("deleted_at",null).is("hidden_at",null));
  if(res.error&&/deleted_at/i.test(res.error.message||""))res=await finish(build());
  return res;
}

// ---------- Pages ----------
// Hash routes: #/ feed, #/search, #/upload, #/saved, #/inbox, #/me, #/u/<user id>, #/settings
let afterSignIn=null;
const AUTH_PAGES=new Set(["upload","saved","me","settings","inbox","dms","dm","admin"]);
let routeReady=false;
function go(hash){if(location.hash===hash)route();else location.hash=hash;}
function route(){
  routeReady=true;
  const m=location.hash.match(/^#\/([a-z]*)\/?(.*)$/)||[];
  if(m[1]==="watch"){
    const id=decodeURIComponent(m[2]||"");
    history.replaceState(null,"",location.pathname+location.search);
    if(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)){if(allVideos.length)setTimeout(()=>jumpToVideo(id));else pendingWatch=id;}
  }
  let name=["search","upload","saved","me","u","settings","inbox","dms","dm","sound","admin"].includes(m[1])?m[1]:"feed";
  // User ids land in inline handlers, so anything that isn't a uuid is refused here.
  if((name==="u"||name==="dm"||name==="sound")&&m[2]&&!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(decodeURIComponent(m[2])))name="feed";
  if(name==="u"&&currentUser&&m[2]===currentUser.id)name="me";
  if(AUTH_PAGES.has(name)&&!currentUser){
    afterSignIn=location.hash; // come back here once signed in
    history.replaceState(null,"",location.pathname+location.search);
    name="feed";
    openAuth();
    if(m[1]==="upload")setMessage("authMessage","Sign in to upload videos.");
  }
  showPage(name==="me"||name==="u"?"profile":name);
  const navName=name==="dm"?"dms":name;
  document.querySelectorAll("[data-nav]").forEach(a=>a.classList.toggle("active",a.dataset.nav===navName));
  if(name==="search")renderSearchPage();
  else if(name==="upload")renderUploadPage();
  else if(name==="saved")renderSaved();
  else if(name==="me")renderProfile(currentUser.id);
  else if(name==="u")renderProfile(decodeURIComponent(m[2]));
  else if(name==="settings")renderSettings();
  else if(name==="inbox"){if(m[2]==="dms")go("#/dms");else renderInbox();} // old #/inbox/dms links
  else if(name==="dms")renderMessages();
  else if(name==="dm"){if(m[2])renderChat(decodeURIComponent(m[2]));else go("#/dms");}
  else if(name==="sound"){if(m[2])renderSound(decodeURIComponent(m[2]),"page");else go("#/");}
  else if(name==="admin"){if(isAdmin)renderAdmin();else go("#/");}
}
function showPage(name){
  const was=document.body.dataset.page;
  document.body.dataset.page=name;
  if(name!=="dm"){leaveTyping();dmWith=null;if(gifTarget==="dm")closeGifPicker();}
  if(name!=="sound")stopSoundPreview();
  if(name!=="feed"&&was==="feed")flushWatch();
  document.querySelectorAll(".page").forEach(p=>{
    // The feed stays laid out while hidden so its scroll position and video survive.
    if(p.dataset.page==="feed")p.classList.toggle("off",name!=="feed");
    else p.hidden=p.dataset.page!==name;
  });
  if(name!=="feed"){
    closeModal("commentsModal");closeModal("soundModal");closeModal("detailsModal");closeModal("shareModal");
    if(activeVideo)activeVideo.pause();
    document.querySelector(`.page[data-page="${name}"]`).scrollTop=0;
  }else if(was&&was!=="feed"&&activeVideo&&!activeVideo.closest(".short")?.classList.contains("paused")){
    startActiveVideo(activeVideo,activeVideo.closest(".short"));
  }
  if(name!=="upload")$("uploadPreview").pause();
}
window.addEventListener("hashchange",route);

// ---------- Account ----------
// The same poster wall as the welcome screens, behind the sign-in form (filled as soon as videos are loaded).
function fillAuthWall(){
  if(!$("authWall").childElementCount&&allVideos.length)
    $("authWall").innerHTML=allVideos.slice(0,24).map(v=>`<img src="${escapeHTML(posterURL(v))}" alt="" loading="lazy">`).join("");
}
function openAuth(signUp=false){
  if(currentUser)return;
  setAuthMode(signUp);
  const inv=pendingInvite();
  $("authInvite").hidden=!(inv&&profiles[inv]);
  if(inv&&profiles[inv])$("authInvite").innerHTML=`${avatarHTML(profiles[inv],"md")}<span><b>${escapeHTML(shownName(inv))}</b> invited you to 4leaf</span>`;
  fillAuthWall();
  openModal("authModal");
}
async function signOut(){
  try{const sub=await currentSub();if(sub&&db)await db.rpc("remove_push_subscription",{p_endpoint:sub.endpoint});}catch{}
  if(db)await db.auth.signOut();
  toast("Signed out");
  go("#/");
}

function setAuthMode(signUp){
  creatingAccount=signUp;
  $("authTitle").textContent=signUp?"Join 4leaf":"Welcome back";
  $("authSub").textContent=signUp?"Post your own videos, follow people and get a feed picked for you.":"Sign in to like, comment, follow and post.";
  $("authSubmit").textContent=signUp?"Create account":"Sign in";
  $("password").autocomplete=signUp?"new-password":"current-password";
  $("password").placeholder=signUp?"Make a password":"Your password";
  $("pwHint").hidden=!signUp;
  $("forgotBtn").hidden=signUp;
  $("authSwitchText").textContent=signUp?"Already have an account?":"New to 4leaf?";
  $("authSwitch").textContent=signUp?"Sign in":"Create an account";
  setMessage("authMessage","");
}

$("authForm").addEventListener("submit",async e=>{
  e.preventDefault();
  if(!db){setMessage("authMessage","Backend unavailable offline.","error");return}
  const email=$("email").value.trim(), password=$("password").value, btn=$("authSubmit");
  if(!$("email").checkValidity()){setMessage("authMessage","Enter a valid email address.","error");$("email").focus();return;}
  if(password.length<6){setMessage("authMessage","Passwords are at least 6 characters.","error");$("password").focus();return;}
  setBusy(btn,true); setMessage("authMessage","");
  const result=creatingAccount
    ?await db.auth.signUp({email,password})
    :await db.auth.signInWithPassword({email,password});
  setBusy(btn,false);
  if(result.error){setMessage("authMessage",result.error.message,"error");return;}
  if(creatingAccount&&!result.data.session){setMessage("authMessage","Check your inbox to confirm your email address.","success");return;}
  closeModal("authModal");
  $("authForm").reset();
  updateAccount();
  toast("Welcome to 4leaf");
});

// Google sign-in: Supabase sends the person to Google and back here, signed in.
// New accounts then go through the welcome screens like email sign-ups (pick a username, interests).
async function signInWithGoogle(){
  if(!db){setMessage("authMessage","Backend unavailable offline.","error");return;}
  setBusy($("googleBtn"),true);
  const {error}=await db.auth.signInWithOAuth({provider:"google",options:{redirectTo:location.origin+location.pathname}});
  if(error){setBusy($("googleBtn"),false);setMessage("authMessage",error.message,"error");}
}
// A username idea from the Google account's name or email, e.g. "Mina Park" -> "minapark".
function suggestedUsername(){
  const m=currentUser?.user_metadata||{};
  const base=(m.full_name||m.name||(currentUser?.email||"").split("@")[0]||"").toLowerCase().normalize("NFKD").replace(/[^a-z0-9_]/g,"").slice(0,20);
  return base.length>=3?base:"";
}

async function forgotPassword(){
  const email=$("email").value.trim();
  if(!email){setMessage("authMessage","Enter your email above first.","error");$("email").focus();return;}
  if(!db)return;
  setMessage("authMessage","Sending reset link…");
  const {error}=await db.auth.resetPasswordForEmail(email,{redirectTo:location.origin+location.pathname});
  setMessage("authMessage",error?error.message:"Check your inbox for a reset link.",error?"error":"success");
}
$("resetForm").addEventListener("submit",async e=>{
  e.preventDefault();
  if(!db)return;
  const btn=$("resetSubmit");
  setBusy(btn,true);setMessage("resetMessage","");
  const {error}=await db.auth.updateUser({password:$("newPassword").value});
  setBusy(btn,false);
  if(error){setMessage("resetMessage",error.message,"error");return;}
  $("resetForm").reset();
  closeModal("resetModal");
  toast("Password updated");
});

let userDataLoad=null;
async function updateAccount(){
  if(!db)return;
  try{
    // The stored session is enough here (the database checks the token on every request), and it needs no network trip.
    const {data}=await db.auth.getSession();
    currentUser=data?.session?.user||null;
    const uid=currentUser?currentUser.id:null;
    $("navSignIn").hidden=!!currentUser;
    if(uid===lastUid&&userDataLoad)await userDataLoad; // another call is already loading this user's data
    if(uid!==lastUid){
      lastUid=uid;
      await (userDataLoad=Promise.all([loadMyProfile(),loadMyLikes(),loadMySaved(),loadMyFollowing(),loadMyBlocks(),loadAdmin()]));
      updateLikeUI();
      maybeOnboard();
      applyInvite(); // signed in after opening someone's invite link
      syncPush();
      // Signed in after asking for a page that needs an account (or the session arrived late): go there now.
      if(currentUser&&afterSignIn){const h=afterSignIn;afterSignIn=null;closeModal("authModal");go(h);}
      watchInbox();
      if(routeReady)route();
    }
    if(currentUser)renderAvatarBtn();
    else $("avatarIconWrap").innerHTML=icon("user");
  }catch{}
}
if(db)db.auth.onAuthStateChange(event=>{
  if(event==="PASSWORD_RECOVERY")openModal("resetModal");
  setTimeout(updateAccount,0);
});

// ---------- Feed data ----------
// For You comes ranked from the database (see supabase/for-you.sql); Following stays newest first.
const FEED_SEED=Math.random().toString(36).slice(2);
let firstPage=null;
async function fetchVideosPage(offset,size){
  if(!db)return {data:[],error:null};
  if(feedMode==="foryou"){
    const res=await db.rpc("for_you",{lim:size,off:offset,seed:FEED_SEED});
    if(!res.error)return res;
  }
  return liveVideos(()=>{
    let q=db.from("videos").select("*").order("created_at",{ascending:false});
    if(feedMode==="following")q=q.in("user_id",[...following]);
    return q;
  },q=>q.range(offset,offset+size-1));
}

async function loadExtrasFor(videos){
  if(!db||!videos.length)return;
  const ids=videos.map(v=>v.id);
  const unknownVideoIds=ids.filter(id=>!stats[String(id)]);
  const unknownUserIds=[...new Set(videos.map(v=>v.user_id))].filter(u=>!profiles[u]);
  const jobs=[];
  if(unknownVideoIds.length){
    jobs.push(db.from("video_stats").select("*").in("video_id",unknownVideoIds).then(r=>{
      (r.data||[]).forEach(row=>{stats[String(row.video_id)]={likes:row.likes,comments:row.comments,views:row.views||0};});
    }));
  }
  if(unknownUserIds.length){
    jobs.push(db.from("profiles").select("*").in("id",unknownUserIds).then(r=>{
      (r.data||[]).forEach(row=>{profiles[row.id]=row;});
    }));
  }
  jobs.push(loadSoundSources(videos));
  await Promise.all(jobs);
}
async function loadSoundSources(videos){
  const ids=[...new Set(videos.map(v=>v.sound_id).filter(id=>id&&!(id in soundSources)))];
  if(!ids.length||!db)return;
  const {data}=await liveVideos(()=>db.from("videos").select("*").in("id",ids));
  ids.forEach(id=>{soundSources[id]=(data||[]).find(v=>v.id===id)||null;});
  await needProfiles((data||[]).map(v=>v.user_id));
}

async function loadExtras(){ await loadExtrasFor(allVideos); }

// ---------- Ranking ----------
// Keeps the server's order but avoids the same creator twice in a row.
function rankFeed(){
  const pool=allVideos.slice();
  const out=[];
  while(pool.length){
    const last=out.length?out[out.length-1].user_id:null;
    let i=pool.findIndex(v=>v.user_id!==last);
    if(i<0)i=0;
    out.push(pool.splice(i,1)[0]);
  }
  allVideos=out;
}

// ---------- Section rendering ----------
// Escapes a caption and highlights its #hashtags.
// ---------- Links ----------
// http(s):// and www. links in captions, comments, bios and DMs are clickable. Links to 4leaf itself open in the app.
const LINK_RE=/\b(?:https?:\/\/|www\.)[^\s<>"'`]+/gi;
const OWN_SITES=["https://4leaf.pages.dev","https://notanaidev.github.io/myfyp"]; // new address first; old links still open in the app
function cleanLink(raw){
  let u=raw.replace(/[.,!?;:'"]+$/,"");
  // A closing bracket belongs to the link only if the link opened one, as in Wikipedia URLs.
  while(/[)\]}]$/.test(u)){const c=u.at(-1),o={")":"(","]":"[","}":"{"}[c];if(u.split(o).length>=u.split(c).length)break;u=u.slice(0,-1).replace(/[.,!?;:'"]+$/,"");}
  return u;
}
const linkHref=u=>/^www\./i.test(u)?"https://"+u:u;
function isOwnLink(href){try{const u=new URL(href);return OWN_SITES.includes(u.origin+u.pathname.replace(/\/(index\.html)?$/,""));}catch{return false;}}
const prettyLink=u=>{const s=u.replace(/^https?:\/\/(www\.)?/i,"").replace(/\/$/,"");return s.length>48?s.slice(0,46)+"…":s;};
function linkHTML(raw){
  const href=linkHref(raw);
  return `<a class="link" href="${escapeHTML(href)}"${isOwnLink(href)?' data-own="1"':' target="_blank" rel="noopener noreferrer nofollow ugc"'}>${escapeHTML(prettyLink(raw))}</a>`;
}
function firstLink(t){for(const m of String(t??"").matchAll(LINK_RE)){const raw=cleanLink(m[0]);if(raw.length>=8)return linkHref(raw);}return null;}
const tagsHTML=t=>escapeHTML(t).replace(/&#39;/g,"'").replace(/#([\p{L}\p{N}_]+)/gu,'<button type="button" class="tag" data-tag="$1">#$1</button>')
  .replace(/(^|[^A-Za-z0-9_])@([A-Za-z0-9_]{3,20})(?![A-Za-z0-9_])/g,'$1<button type="button" class="tag mention" data-mention="$2">@$2</button>');
const captionHTML=t=>{
  t=String(t??"");let out="",last=0;
  for(const m of t.matchAll(LINK_RE)){
    const raw=cleanLink(m[0]);
    if(raw.length<8)continue;
    out+=tagsHTML(t.slice(last,m.index))+linkHTML(raw);last=m.index+raw.length;
  }
  return out+tagsHTML(t.slice(last));
};
// Preview card under a DM with a link (title, image, site), filled in by the helper service.
const previewCache=new Map();
function linkCardHTML(text){
  const href=firstLink(text);
  if(!href)return "";
  if(isOwnLink(href))return `<a class="link link-card" href="${escapeHTML(href)}" data-own="1"><img src="icons/og.png" alt=""><span class="lc-text"><b>4leaf</b><small>Short videos, picked for you.</small><i>4leaf.pages.dev</i></span></a>`;
  return `<a class="link link-card pending" href="${escapeHTML(href)}" target="_blank" rel="noopener noreferrer nofollow ugc" data-preview="${escapeHTML(href)}"></a>`;
}
function hydrateLinkCards(root){
  root.querySelectorAll(".link-card.pending").forEach(async card=>{
    const url=card.dataset.preview;
    if(!previewCache.has(url))previewCache.set(url,fetch(`${GIF_API}/preview?url=${encodeURIComponent(url)}`).then(r=>r.ok?r.json():null).catch(()=>null));
    const p=await previewCache.get(url);
    if(!p||(!p.title&&!p.image)){card.remove();return;}
    card.classList.remove("pending");
    card.innerHTML=(p.image?`<img src="${escapeHTML(p.image)}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.remove()">`:"")
      +`<span class="lc-text">${p.title?`<b>${escapeHTML(p.title)}</b>`:""}${p.description?`<small>${escapeHTML(p.description)}</small>`:""}<i>${escapeHTML(p.site||"")}</i></span>`;
    const log=card.closest(".chat-log");
    if(log&&log.scrollHeight-log.scrollTop-log.clientHeight<400)log.scrollTop=log.scrollHeight;
  });
}
// @name links: find the account by username (usernames are lowercase) and open its profile.
async function openMention(name){
  name=name.toLowerCase();
  let p=Object.values(profiles).find(x=>x?.username===name);
  if(!p&&db){const {data}=await db.from("profiles").select("*").eq("username",name).maybeSingle();if(data){profiles[data.id]=data;p=data;}}
  if(!p){toast(`No one is called @${name}`);return;}
  closeModal("commentsModal");openUserProfile(p.id);
}
function openTag(tag){$("searchInput").value="#"+tag;rememberSearch("#"+tag);closeModal("commentsModal");go("#/search");}
// Capture phase, so a tap on a hashtag doesn't also pause the video underneath.
document.addEventListener("click",e=>{
  const a=e.target.closest("a.link");
  if(a){
    e.stopPropagation();
    if(a.dataset.own){e.preventDefault();closeModal("commentsModal");location.hash=new URL(a.href).hash||"#/";if(!new URL(a.href).hash)go("#/");}
    return;
  }
  const m=e.target.closest("[data-mention]");
  if(m){e.stopPropagation();e.preventDefault();openMention(m.dataset.mention);return;}
  const t=e.target.closest("[data-tag]");
  if(!t)return;
  e.stopPropagation();e.preventDefault();
  openTag(t.dataset.tag);
},true);

// ---------- @mention suggestions while typing ----------
// Typing @ and a few letters in a comment, caption or bio lists matching usernames; tap one to fill it in.
let mentionFor=null,mentionTimer=0,mentionReq=0;
function mentionWord(el){
  const before=el.value.slice(0,el.selectionStart),m=before.match(/(?:^|[^A-Za-z0-9_])@([A-Za-z0-9_]{1,20})$/);
  return m?{q:m[1].toLowerCase(),start:el.selectionStart-m[1].length}:null;
}
function hideMentions(){$("mentionPop").hidden=true;mentionFor=null;}
async function suggestMentions(el){
  const w=mentionWord(el);
  if(!w||!db){hideMentions();return;}
  const req=++mentionReq;
  const {data}=await db.from("profiles").select("id,username,display_name,avatar_url").ilike("username",w.q.replace(/_/g,"\\_")+"%").order("username").limit(5);
  if(req!==mentionReq||document.activeElement!==el)return;
  const list=(data||[]).filter(p=>!blocked.has(p.id));
  if(!list.length){hideMentions();return;}
  list.forEach(p=>{profiles[p.id]={...profiles[p.id],...p};});
  const pop=$("mentionPop"),r=el.getBoundingClientRect();
  pop.innerHTML=list.map(p=>`<button type="button" role="option" data-pick="${escapeHTML(p.username)}">${avatarHTML(profiles[p.id],"sm")}<span>@${escapeHTML(p.username)}${p.display_name?` <small>${escapeHTML(p.display_name)}</small>`:""}</span></button>`).join("");
  pop.style.left=Math.max(8,r.left)+"px";pop.style.width=Math.min(280,r.width)+"px";
  pop.style.bottom=(innerHeight-r.top+6)+"px";
  pop.hidden=false;mentionFor=el;
}
function pickMention(name){
  const el=mentionFor,w=el&&mentionWord(el);if(!w)return hideMentions();
  const end=el.selectionStart,text=name+" ";
  el.value=el.value.slice(0,w.start)+text+el.value.slice(end);
  const pos=w.start+text.length;el.setSelectionRange(pos,pos);
  el.dispatchEvent(new Event("input",{bubbles:true}));
  hideMentions();el.focus();
}
["commentInput","title","manageCaption","profileBio"].forEach(id=>{
  const el=$(id);if(!el)return;
  el.addEventListener("input",()=>{clearTimeout(mentionTimer);if(mentionFor&&!mentionWord(el))hideMentions();mentionTimer=setTimeout(()=>suggestMentions(el),150);});
  el.addEventListener("blur",()=>setTimeout(()=>{if(mentionFor===el)hideMentions();},150));
  el.addEventListener("keydown",e=>{if(e.key==="Escape"&&mentionFor===el){hideMentions();e.stopPropagation();}});
});
$("mentionPop").addEventListener("mousedown",e=>e.preventDefault()); // keep the text box focused
$("mentionPop").addEventListener("click",e=>{const b=e.target.closest("[data-pick]");if(b)pickMention(b.dataset.pick);});
function sectionHTML(v,i){
  const isLiked=liked.has(String(v.id));
  const isSaved=saved.has(String(v.id));
  const st=stats[String(v.id)]||{likes:0,comments:0};
  const isFollowing=following.has(v.user_id);
  const isSelf=currentUser&&v.user_id===currentUser.id;
  const uid=escapeHTML(v.user_id),name=escapeHTML(shownName(v.user_id));
  const poster=escapeHTML(posterURL(v));
  return `
  <section class="short" data-id="${escapeHTML(v.id)}" data-index="${i}" aria-label="${escapeHTML(v.title||"Video")}">
    <div class="player">
      <video data-src="${escapeHTML(videoURL(v))}" poster="${poster}" playsinline webkit-playsinline loop ${soundOn?"":"muted"} preload="none"></video>
      <div class="play-state"><svg viewBox="0 0 24 24"><use href="#i-play"/></svg></div>
      <div class="short-info">
        <div class="uploader">
          <button class="uploader-user" data-action="profile" data-uid="${uid}">${name}</button>
          ${currentUser&&!isSelf?`<button class="follow-btn ${isFollowing?"following":""}" data-action="follow" data-uid="${uid}">${followLabel(v.user_id)}</button>`:""}
        </div>
        <p class="short-title">${captionHTML(v.title||"Untitled")}</p>
        ${v.description?`<p class="short-description">${captionHTML(v.description)}</p>`:""}
        ${(()=>{const src=v.sound_id&&soundSources[v.sound_id],by=escapeHTML(nameOf(src?src.user_id:v.user_id));
          return `<button class="sound" data-action="sound" data-sound="${escapeHTML(src?v.sound_id:v.id)}" aria-label="Sound: original sound by ${by}">${icon("music")}<div class="track"><span>original sound · ${by}</span><span>original sound · ${by}</span></div></button>`;})()}
      </div>
    </div>
    <div class="actions">
      <div class="av-wrap">
        <button class="rail-av" data-action="profile" data-uid="${uid}" aria-label="${name}'s profile">${avatarHTML(profiles[v.user_id],"rail")}</button>
        ${currentUser&&!isSelf?`<button class="plusdot" data-action="follow" data-uid="${uid}" aria-label="Follow ${name}" ${isFollowing?"hidden":""}>${icon("plus")}</button>`:""}
      </div>
      <button class="action ${isLiked?"liked":""}" data-action="like" aria-pressed="${isLiked}" aria-label="Like">
        <span class="action-icon"><svg class="i off"><use href="#i-like"/></svg><svg class="i on"><use href="#i-like-on"/></svg></span><span class="count">${fmt(st.likes)}</span>
      </button>
      <button class="action" data-action="comment" aria-label="Comments">
        <span class="action-icon">${icon("comment")}</span><span class="comment-count">${fmt(st.comments)}</span>
      </button>
      <button class="action ${isSaved?"saved":""}" data-action="save" aria-pressed="${isSaved}" aria-label="Save">
        <span class="action-icon"><svg class="i off"><use href="#i-bookmark"/></svg><svg class="i on"><use href="#i-bookmark-on"/></svg></span><span>Save</span>
      </button>
      <button class="action" data-action="share" aria-label="Share">
        <span class="action-icon">${icon("share")}</span><span>Share</span>
      </button>
      ${(()=>{const src=v.sound_id&&soundSources[v.sound_id];
        return `<button class="disc" type="button" data-action="sound" data-sound="${escapeHTML(src?v.sound_id:v.id)}" aria-label="Videos with this sound"><img src="${escapeHTML(posterURL(src||v))}" alt="" loading="lazy"></button>`;})()}
    </div>
  </section>`;
}

function renderFeed(){
  const feed=$("feed");
  if(observer)observer.disconnect();
  playbackRequest++;
  activeVideo=null;activeId=null;$("seekFill").style.width="0";
  clearTimeout(tapTimer);tapTimer=null;
  if(!allVideos.length){
    feed.innerHTML="";
    return;
  }
  $("empty").hidden=true;
  feed.innerHTML=allVideos.map((v,i)=>sectionHTML(v,i)).join("");
  setupObserver();
  warmVideos(0);
}

function appendSections(videos,startIndex=allVideos.length-videos.length){
  const feed=$("feed");
  feed.insertAdjacentHTML("beforeend",videos.map((v,i)=>sectionHTML(v,startIndex+i)).join(""));
  const sections=feed.querySelectorAll(".short");
  for(let i=sections.length-videos.length;i<sections.length;i++){
    if(observer)observer.observe(sections[i]);
  }
}

let loopAppending=false;
let loopCycles=0;
function appendLoopBatch(){
  // Once the server has no more pages, repeat the loaded feed from its beginning.
  // Copies share a data-id with the original, so every per-video DOM update uses sectionsOf().
  if(loopAppending||hasMore||!allVideos.length)return;
  loopAppending=true;
  const startIndex=$("feed").querySelectorAll(".short").length;
  appendSections(allVideos.slice(),startIndex);
  loopCycles++;
  loopAppending=false;
}

let playbackRequest=0;

function warmVideos(activeIndex){
  if($("feed").classList.contains("paging")){pendingWarm=activeIndex;return;} // run once the swipe lands
  pendingWarm=null;
  // Keep the active video, the next two and the previous one loaded so swiping either way starts instantly.
  const sections=[...$("feed").querySelectorAll(".short")];
  const primary=sections[activeIndex]?.querySelector("video");
  const primaryReady=!primary||primary.readyState>=3||primary.error;
  if(!primaryReady)primary.addEventListener("canplay",()=>{
    const now=activeVideo?Number(activeVideo.closest(".short")?.dataset.index)||0:activeIndex;
    if(now===activeIndex)warmVideos(activeIndex);
  },{once:true});
  sections.forEach((section,index)=>{
    const video=section.querySelector("video");
    if(!video)return;
    const inWindow=liteMode?index>=activeIndex&&index<=activeIndex+1:index>=activeIndex-1&&index<=activeIndex+2;
    // Neighbours start loading once the active video can play, so they don't slow its start.
    if(index===activeIndex||(primaryReady&&inWindow)){
      video.preload="auto";
      const source=video.dataset.src;
      if(source&&video.getAttribute("src")!==source){
        video.src=source;
        video.load();
      }
    }else if(!inWindow){
      video.preload="none";
      // Never tear down the active decoder during a scroll transition.
      if(video!==activeVideo&&video.hasAttribute("src")){
        video.pause();
        video.removeAttribute("src");
        video.load();
      }
    }
  });
}

function resetVideo(video){
  if(!video)return;
  try{video.pause();}catch{}
}

async function startActiveVideo(video,section){
  const request=++playbackRequest;
  const source=video.dataset.src;
  if(source&&video.getAttribute("src")!==source)video.src=source;
  video.muted=!soundOn;
  video.playsInline=true;
  section.classList.toggle("loading",video.paused||video.readyState<3);
  section.classList.remove("video-error");
  if(document.hidden||section.classList.contains("paused")||document.body.dataset.page!=="feed")return;
  // play() is called right away, never after waiting: when this runs as a swipe lands it still counts as part
  // of the touch, which iPads require before a video may play with sound. If it isn't loaded yet it simply
  // starts as soon as it can.
  const fail=error=>{
    if(request===playbackRequest&&activeVideo===video&&error?.name!=="AbortError"){
      section.classList.remove("loading");
      if(video.error)section.classList.add("video-error");else section.classList.add("paused");
    }
  };
  try{await video.play();}
  catch(error){
    if(request!==playbackRequest||activeVideo!==video)return;
    // Sound refused (no touch involved, e.g. auto scroll): play muted instead of stopping. A tap turns the sound on.
    if(error?.name!=="NotAllowedError"||video.muted){fail(error);return;}
    video.muted=true;
    try{await video.play();}catch(e){fail(e);return;}
  }
  if(request===playbackRequest&&!video.paused&&video.readyState>=3)section.classList.remove("loading");
}

let feedLanded=null,pendingWarm=null,activatedAt=0;
// Make a section's video the one playing. play() comes first (it must run inside the touch on iPads and
// should start as fast as possible); loading the neighbouring videos comes after.
function activateSection(section){
  const video=section?.querySelector("video");
  if(!video||video===activeVideo)return;
  playbackRequest++;
  flushWatch();
  if(activeVideo)resetVideo(activeVideo);
  activeVideo?.closest(".short")?.classList.remove("active");
  activeVideo=video;
  activeId=section.dataset.id;
  section.classList.add("active");
  activatedAt=performance.now();
  video.loop=!autoScroll;
  section.classList.remove("paused","video-error");
  startActiveVideo(video,section);
  warmVideos(Number(section.dataset.index)||0);
  $("seekFill").style.width=(video.duration?video.currentTime/video.duration*100:0)+"%";
  showUnmutePill();
  maybeSwipeHint();
}
function setupObserver(){
  const visibility=new Map();
  let selectionFrame=0;
  observer=new IntersectionObserver(entries=>{
    entries.forEach(entry=>{
      visibility.set(entry.target,entry.isIntersecting?entry.intersectionRatio:0);
    });
    if(selectionFrame)return;
    selectionFrame=requestAnimationFrame(pickActive);
  },{root:$("feed"),threshold:[0,0.25,0.5,0.75,1]});
  // Switching videos (pausing, loading neighbours) is heavy on iPads, so it waits until a swipe has landed.
  function pickActive(){
      selectionFrame=0;
      if($("feed").classList.contains("paging"))return;
      let bestSection=null,bestRatio=0.5;
      visibility.forEach((ratio,section)=>{
        if(!section.isConnected){visibility.delete(section);return;}
        if(ratio>bestRatio){bestRatio=ratio;bestSection=section;}
      });

      if(!bestSection){
        if(activeVideo){playbackRequest++;flushWatch();resetVideo(activeVideo);activeVideo=null;activeId=null;$("seekFill").style.width="0%";}
        return;
      }

      const video=bestSection.querySelector("video");
      if(!video)return;

      // Anything else still playing (e.g. a swipe reversed mid-glide) stops now.
      document.querySelectorAll("#feed video").forEach(o=>{if(o!==video&&o!==activeVideo&&!o.paused)o.pause();});
      if(video!==activeVideo){
        activateSection(bestSection);
      }else{
        video.muted=!soundOn;
        if(video.paused&&!bestSection.classList.contains("paused")&&!document.hidden){
          startActiveVideo(video,bestSection);
        }
      }
  }
  feedLanded=pickActive;

  document.querySelectorAll(".short").forEach(section=>observer.observe(section));
}

// Keep the loading indicator in sync with the media pipeline and recover delayed loads.
$("feed").addEventListener("playing",e=>{
  const video=e.target;
  if(video.tagName!=="VIDEO")return;
  video.closest(".short")?.classList.remove("loading","video-error");
},true);
$("feed").addEventListener("waiting",e=>{
  const video=e.target;
  if(video.tagName!=="VIDEO"||video!==activeVideo)return;
  video.closest(".short")?.classList.add("loading");
  if(video.currentTime>0.3)noteStall(); // ran out of video mid-play
},true);
$("feed").addEventListener("playing",e=>{
  if(e.target===activeVideo&&activatedAt&&performance.now()-activatedAt>2500)noteStall(); // slow to start
  activatedAt=0;
},true);
$("feed").addEventListener("error",e=>{
  const video=e.target;
  if(video.tagName!=="VIDEO")return;
  // The lighter copy of an older video may not exist yet: fall back to the normal one.
  if(video.getAttribute("src")?.includes(LITE)){
    const v=allVideos.find(x=>String(x.id)===video.closest(".short")?.dataset.id);
    if(v){video.dataset.src=videoURL(v,STREAM);video.src=video.dataset.src;if(video===activeVideo)video.play().catch(()=>{});return;}
  }
  const section=video.closest(".short");
  section?.classList.remove("loading");
  section?.classList.add("video-error");
},true);
$("feed").addEventListener("canplay",e=>{
  const video=e.target;
  if(video.tagName!=="VIDEO"||video!==activeVideo||!video.paused)return;
  const section=video.closest(".short");
  if(section&&!section.classList.contains("paused")&&!document.hidden)startActiveVideo(video,section);
},true);

// Recover from an unexpected browser/media pause, but respect an intentional pause.
$("feed").addEventListener("pause",e=>{
  const video=e.target;
  if(video.tagName!=="VIDEO"||video!==activeVideo)return;
  const section=video.closest(".short");
  if(!section||section.classList.contains("paused")||document.hidden)return;
  setTimeout(()=>{
    if(video===activeVideo&&video.paused&&!section.classList.contains("paused")&&!document.hidden){
      startActiveVideo(video,section);
    }
  },180);
},true);

// ---------- First-run hints ----------
let pillShown=false,pillTimer=null;
function showUnmutePill(){
  if(pillShown||soundOn)return;
  pillShown=true;
  $("unmutePill").classList.add("show");
  $("unmutePill").tabIndex=0;
  pillTimer=setTimeout(hideUnmutePill,6000);
}
function hideUnmutePill(){
  clearTimeout(pillTimer);
  $("unmutePill").classList.remove("show");
  $("unmutePill").tabIndex=-1;
}
let hintStarted=false,hintSeen=false;
try{hintSeen=!!window.localStorage.getItem("myfyp_hint")}catch{}
function maybeSwipeHint(){
  if(hintStarted||hintSeen)return;
  hintStarted=true;
  setTimeout(()=>{if($("feed").scrollTop<10)$("swipeHint").classList.add("show");},2000);
}
function dismissSwipeHint(){
  $("swipeHint").classList.remove("show");
  if(!hintSeen){hintSeen=true;try{window.localStorage.setItem("myfyp_hint","1")}catch{}}
}

// ---------- Feed loaders ----------
function showEmpty(title,text){
  $("emptyTitle").textContent=title;
  $("emptyText").textContent=text;
  $("empty").hidden=false;
}

async function loadVideos(){
  loopAppending=false;
  loopCycles=0;
  $("empty").hidden=true;
  $("loading").hidden=false;
  pageOffset=0;hasMore=true;allVideos=[];
  if(observer)observer.disconnect();

  if(!db){
    $("loading").hidden=true;
    showEmpty("Connection unavailable","Could not initialize video service.");
    return false;
  }
  if(feedMode==="following"){
    if(!currentUser){$("loading").hidden=true;$("feed").innerHTML="";showEmpty("Sign in required","Sign in to see videos from people you follow.");return false;}
    if(!following.size){$("loading").hidden=true;$("feed").innerHTML="";showEmpty("Nothing here yet","Follow creators to see their latest videos.");return false;}
  }

  const pre=feedMode==="foryou"?firstPage:null;firstPage=null;
  const {data,error}=await(pre||fetchVideosPage(0,PAGE_SIZE));
  $("loading").hidden=true;

  if(error){$("feed").innerHTML="";showEmpty("Couldn't load videos",error.message);return false;}

  let videos=(data||[]).filter(v=>!blocked.has(v.user_id));
  for(const v of pendingLiveVideos.values()){
    if(!blocked.has(v.user_id)&&!videos.some(x=>String(x.id)===String(v.id))&&(feedMode!=="following"||following.has(v.user_id)))videos.push(v);
  }
  pendingLiveVideos.clear();
  pageOffset=PAGE_SIZE;
  hasMore=(data||[]).length===PAGE_SIZE;
  allVideos=videos;obFillWall();fillAuthWall();
  await loadExtras();
  if(feedMode==="foryou")rankFeed();
  renderFeed();
  $("feed").scrollTop=0;
  if(pendingWatch){const id=pendingWatch;pendingWatch=null;setTimeout(()=>jumpToVideo(id));}
  // If the first fetch already reached the end, create the first repeated pass
  // immediately so even a tiny feed can scroll and continue looping.
  if(!hasMore&&videos.length)appendLoopBatch();

  if(!videos.length){
    $("feed").innerHTML="";
    if(feedMode==="following")showEmpty("Nothing here yet","Follow creators to see their latest videos.");
    else showEmpty("No videos yet","Videos you and others upload will appear here.");
    return false;
  }
  return true;
}

function watchVideos(){
  if(!db)return;
  if(videoChannel)db.removeChannel(videoChannel);
  videoChannel=db.channel("public-video-feed")
    .on("postgres_changes",{event:"INSERT",schema:"public",table:"videos"},async ({new:v})=>{
      if(!v||blocked.has(v.user_id)||(feedMode==="following"&&!following.has(v.user_id)))return;
      if(!allVideos.length){pendingLiveVideos.set(String(v.id),v);return;}
      if(allVideos.some(x=>String(x.id)===String(v.id)))return;
      await loadExtrasFor([v]);
      allVideos.push(v);
      if($("feed").querySelector(".short"))appendSections([v]);
      else renderFeed();
      $("empty").hidden=true;
    })
    .on("postgres_changes",{event:"UPDATE",schema:"public",table:"videos"},({new:v})=>{
      if(!v)return;
      const index=allVideos.findIndex(x=>String(x.id)===String(v.id));
      if(v.deleted_at||v.hidden_at){
        if(index>=0){
          allVideos.splice(index,1);
          sectionsOf(v.id).forEach(el=>el.remove());
        }
        return;
      }
      if(index>=0){
        allVideos[index]=v;
        sectionsOf(v.id).forEach(el=>{
          const title=el.querySelector(".short-title");
          if(title)title.innerHTML=captionHTML(v.title||"Untitled");
          const desc=el.querySelector(".short-description");
          if(desc&&v.description)desc.innerHTML=captionHTML(v.description);
        });
      }
    })
    .subscribe();
}

async function loadMoreVideos(){
  if(loadingMore||!hasMore||!db)return;
  loadingMore=true;
  try{
    const {data,error}=await fetchVideosPage(pageOffset,PAGE_SIZE);
    if(error||!data||!data.length){hasMore=false;return;}
    pageOffset+=PAGE_SIZE;
    if(data.length<PAGE_SIZE)hasMore=false;
    const fresh=data.filter(v=>!blocked.has(v.user_id)&&!allVideos.some(x=>String(x.id)===String(v.id)));
    if(fresh.length){
      await loadExtrasFor(fresh);
      allVideos.push(...fresh);
      appendSections(fresh);
    }
  }finally{
    loadingMore=false;
    if(!hasMore)appendLoopBatch();
  }
}

$("feed").addEventListener("scroll",()=>{
  const f=$("feed");
  $("pagerUp").disabled=f.scrollTop<10;
  if(f.scrollTop>20&&$("swipeHint").classList.contains("show"))dismissSwipeHint();
  else if(f.scrollTop>20&&!hintSeen)dismissSwipeHint();
  if(!allVideos.length)return;
  if(f.scrollTop+f.clientHeight>=f.scrollHeight-700){
    if(hasMore){
      if(!loadingMore)loadMoreVideos();
    }else{
      appendLoopBatch();
    }
  }
},{passive:true});

function pageFeed(dir){
  const f=$("feed"),h=f.clientHeight;
  glideFeed(Math.max(0,Math.round(f.scrollTop/h)+dir)*h);
}

// ---------- Paging ----------
// TikTok-style: on touch the feed follows the finger 1:1, then glides exactly one video up or down
// (or back) with an ease-out, however hard it was flicked. Mouse wheels and trackpads keep native snapping.
let glideFrame=0,glideTimer=0,glideStartTimer=0;
function endPaging(){
  $("feed").classList.remove("paging");
  feedLanded?.();
  if(pendingWarm!==null)warmVideos(pendingWarm);
}
function glideFeed(top,speed=0){
  const f=$("feed");
  top=Math.max(0,Math.min(top,f.scrollHeight-f.clientHeight));
  cancelAnimationFrame(glideFrame);
  f.classList.add("paging");
  const from=f.scrollTop,dist=top-from,h=f.clientHeight||1;
  if(Math.abs(dist)<1||matchMedia("(prefers-reduced-motion: reduce)").matches){f.scrollTop=top;endPaging();return;}
  // Longer for longer trips, shorter when flicked fast (speed in px/ms).
  const dur=Math.max(170,Math.min(360,Math.abs(dist)/h*380-Math.min(Math.abs(speed),3)*40));
  const t0=performance.now(),ease=t=>1-Math.pow(1-t,3);
  const step=now=>{
    const t=Math.min(1,(now-t0)/dur);
    f.scrollTop=from+dist*ease(t);
    if(t<1)glideFrame=requestAnimationFrame(step);
  };
  glideFrame=requestAnimationFrame(step);
  // Landing (and so starting the next video) runs from a timer set during the touch: iPads count timers
  // under a second old as part of the touch, so the new video may start with sound.
  clearTimeout(glideTimer);clearTimeout(glideStartTimer);
  // With this ease-out the video is ~90% on screen at 55% of the glide: start it then, so it's already
  // playing as it settles. Both timers are set inside the touch, which iPads need for sound.
  const target=[...f.querySelectorAll(".short")][Math.round(top/h)];
  if(target&&target.querySelector("video")!==activeVideo)glideStartTimer=setTimeout(()=>activateSection(target),dur*0.55);
  glideTimer=setTimeout(()=>{cancelAnimationFrame(glideFrame);glideFrame=0;f.scrollTop=top;endPaging();},dur);
}
(()=>{
  const f=$("feed");
  let y0=0,x0=0,top0=0,axis=null,samples=[],tracking=false;
  f.addEventListener("touchstart",e=>{
    tracking=false;
    if(e.touches.length!==1||e.target.closest(".seek,input,textarea,select"))return;
    cancelAnimationFrame(glideFrame);glideFrame=0;clearTimeout(glideTimer);clearTimeout(glideStartTimer);
    f.classList.add("paging");
    const t=e.touches[0];
    x0=t.clientX;y0=t.clientY;top0=f.scrollTop;axis=null;samples=[[e.timeStamp,y0]];tracking=true;
  },{passive:true});
  f.addEventListener("touchmove",e=>{
    if(!tracking)return;
    const t=e.touches[0],dx=t.clientX-x0,dy=t.clientY-y0;
    if(e.cancelable)e.preventDefault();
    if(!axis){if(Math.abs(dx)<6&&Math.abs(dy)<6)return;axis=Math.abs(dy)>=Math.abs(dx)?"y":"x";}
    if(axis!=="y")return; // sideways swipes are handled by onSwipe
    const h=f.clientHeight,base=Math.round(top0/h)*h;
    // Never more than one video away from where the drag began.
    f.scrollTop=Math.max(0,Math.max(base-h,Math.min(base+h,top0-dy)));
    samples.push([e.timeStamp,t.clientY]);
    if(samples.length>6)samples.shift();
  },{passive:false});
  const end=e=>{
    if(!tracking)return;
    tracking=false;
    const h=f.clientHeight,base=Math.round(top0/h);
    if(axis!=="y"){glideFeed(base*h);return;}
    const last=e.changedTouches?.[0]?.clientY??samples.at(-1)[1],dy=last-y0;
    // Velocity over the last ~100ms of the drag (px/ms, positive = finger moving down).
    const recent=samples.filter(s=>e.timeStamp-s[0]<100),first=recent[0]||samples[0];
    const v=e.timeStamp-first[0]>0?(last-first[1])/(e.timeStamp-first[0]):0;
    let target=base;
    if(dy<-h*0.2||v<-0.3)target=base+1;
    else if(dy>h*0.2||v>0.3)target=base-1;
    // Not preloaded yet (very fast swiping): start loading it now so it's ready when the swipe lands.
    const next=target!==base&&f.querySelectorAll(".short")[target]?.querySelector("video");
    if(next&&!next.getAttribute("src")&&next.dataset.src){next.preload="auto";next.src=next.dataset.src;}
    glideFeed(target*h,v);
  };
  f.addEventListener("touchend",end,{passive:true});
  f.addEventListener("touchcancel",end,{passive:true});
})();

function setFeedMode(mode){
  if(feedMode===mode)return;
  feedMode=mode;
  $("tabForYou").classList.toggle("active",mode==="foryou");
  $("tabFollowing").classList.toggle("active",mode==="following");
  $("tabForYou").setAttribute("aria-selected",String(mode==="foryou"));
  $("tabFollowing").setAttribute("aria-selected",String(mode==="following"));
  loadVideos();
}

// ---------- Video metadata & gestures ----------
$("feed").addEventListener("loadedmetadata",e=>{
  const v=e.target;
  if(v.tagName!=="VIDEO"||!v.videoWidth||!v.videoHeight)return;
  const ar=Math.min(Math.max(v.videoWidth/v.videoHeight,0.4),2.4);
  const s=v.closest(".short");
  s.style.setProperty("--ar",ar);
  s.dataset.shape=ar<0.8?"portrait":"wide";
},true);

// A view counts once someone has watched 2 seconds, once per video per visit.
const viewed=new Set();
// Watch time feeds the For You ranking: 1.0 = watched once through, higher when it loops.
const watchProg={},watchSent={};
function trackWatch(v){
  const id=v.closest(".short")?.dataset.id;
  if(!id||!v.duration)return;
  const w=watchProg[id]||(watchProg[id]={loops:0,last:0,best:0});
  if(!seeking&&v.currentTime+0.5<w.last)w.loops++; // jumped back to the start: it looped
  w.last=v.currentTime;
  w.best=Math.max(w.best,Math.min(3,w.loops+v.currentTime/v.duration));
}
function flushWatch(id=activeId){
  const w=id&&watchProg[String(id)];
  if(!w)return;
  w.last=0;
  if(!currentUser||!db||w.best<0.05||w.best<(watchSent[id]||0)+0.05)return;
  watchSent[id]=w.best;
  db.rpc("record_watch",{vid:String(id),frac:w.best}).then(()=>{},()=>{});
}
function countView(v){
  const id=v.closest(".short")?.dataset.id;
  if(!id||viewed.has(id)||v.currentTime<2||!db)return;
  viewed.add(id);
  const st=stats[id]||(stats[id]={likes:0,comments:0,views:0});
  st.views=(st.views||0)+1;
  db.rpc("record_view",{vid:id}).then(()=>{},()=>{});
}
$("feed").addEventListener("timeupdate",e=>{
  if(e.target===activeVideo){countView(e.target);trackWatch(e.target);if(!e.target.paused)e.target.closest(".short")?.classList.remove("loading");} // time moving = playing
  const v=e.target;
  if(v!==activeVideo||!v.duration||seeking)return;
  $("seekFill").style.width=(v.currentTime/v.duration*100)+"%";
},true);

const seekEl=$("seek");
let seeking=false;
function seekTo(e){
  if(!activeVideo||!activeVideo.duration)return;
  const r=seekEl.getBoundingClientRect();
  const f=Math.min(1,Math.max(0,(e.clientX-r.left)/r.width));
  activeVideo.currentTime=f*activeVideo.duration;
  $("seekFill").style.width=(f*100)+"%";
}
seekEl.addEventListener("pointerdown",e=>{seeking=true;seekEl.classList.add("dragging");seekEl.setPointerCapture(e.pointerId);seekTo(e)});
seekEl.addEventListener("pointermove",e=>{if(seeking)seekTo(e)});
seekEl.addEventListener("pointerup",()=>{seeking=false;seekEl.classList.remove("dragging")});
seekEl.addEventListener("pointercancel",()=>{seeking=false;seekEl.classList.remove("dragging")});

// Long-press 2x speed
document.addEventListener("pointerdown",e=>{
  if(e.button>0)return;
  const player=e.target.closest(".player");
  if(!player||e.target.closest("[data-action],[data-tag]"))return;
  const section=player.closest(".short");
  if(!section||section.dataset.id!==activeId)return;
  clearTimeout(pressTimer);
  pressTimer=setTimeout(()=>{
    if(activeVideo){
      activeVideo.playbackRate=2;
      pressSpeedup=true;
      showSpeedBadge(player);
      suppressNextClick=true;
      buzz(8);
    }
  },400);
});
document.addEventListener("pointerup",()=>{
  clearTimeout(pressTimer);
  if(pressSpeedup){
    if(activeVideo)activeVideo.playbackRate=1;
    pressSpeedup=false;
    hideSpeedBadge();
    suppressNextClick=true;
  }
});
document.addEventListener("pointercancel",()=>{
  clearTimeout(pressTimer);
  if(pressSpeedup){
    if(activeVideo)activeVideo.playbackRate=1;
    pressSpeedup=false;
    hideSpeedBadge();
  }
});

function showSpeedBadge(player){
  let b=player.querySelector(".speed-badge");
  if(!b){b=document.createElement("div");b.className="speed-badge";player.appendChild(b);}
  b.textContent="2×";
}
function hideSpeedBadge(){document.querySelectorAll(".speed-badge").forEach(b=>b.remove());}
function showSeekHint(player,text,side){
  const h=document.createElement("div");
  h.className="seek-hint "+side;
  h.textContent=text;
  player.appendChild(h);
  setTimeout(()=>h.remove(),700);
}

// Tap / double-tap zones
$("feed").addEventListener("click",async e=>{
  const section=e.target.closest(".short");
  if(!section)return;
  const action=e.target.closest("[data-action]");
  const video=section.querySelector("video");

  if(!action){
    if(!e.target.closest(".player"))return;
    if(suppressNextClick){suppressNextClick=false;return;}
    if(section.classList.contains("video-error")){
      // Tap to retry a failed video
      video.removeAttribute("src");
      section.classList.remove("video-error");
      if(video===activeVideo)startActiveVideo(video,section);
      else warmVideos(Number(section.dataset.index)||0);
      return;
    }
    if(soundOn&&video.muted&&!video.paused){video.muted=false;lastTapTime=0;return;} // sound was held back by the browser
    const now=Date.now();
    if(now-lastTapTime<300){
      if(tapTimer){clearTimeout(tapTimer);tapTimer=null;}
      const player=e.target.closest(".player");
      const r=player.getBoundingClientRect();
      const relX=(e.clientX-r.left)/r.width;
      if(relX<0.35){
        video.currentTime=Math.max(0,video.currentTime-10);
        showSeekHint(player,"−10s","left");
      }else if(relX>0.65){
        video.currentTime=Math.min(video.duration||0,video.currentTime+10);
        showSeekHint(player,"+10s","right");
      }else{
        const id=section.dataset.id;
        if(!liked.has(id))toggleLike(id);
        if(currentUser){
          const b=document.createElement("span");
          b.className="burst";
          b.style.left=(e.clientX-r.left)+"px";
          b.style.top=(e.clientY-r.top)+"px";
          // The 4leaf clover pops, with little clovers flying out around it.
          b.innerHTML='<i class="burst-clover"></i>'+[0,60,120,180,240,300].map(a=>`<b style="--a:${a+Math.round(Math.random()*24-12)}deg;--d:${44+Math.round(Math.random()*22)}px"></b>`).join("");
          player.appendChild(b);
          setTimeout(()=>b.remove(),720);
        }
      }
      lastTapTime=0;
    }else{
      lastTapTime=now;
      if(tapTimer)clearTimeout(tapTimer);
      tapTimer=setTimeout(()=>{
        tapTimer=null;
        if(video.paused){video.play().catch(()=>{});section.classList.remove("paused");}
        else{video.pause();section.classList.add("paused");}
      },300);
    }
    return;
  }

  const id=section.dataset.id;
  const v=allVideos.find(x=>String(x.id)===id);

  switch(action.dataset.action){
    case "like":toggleLike(id);break;
    case "comment":openComments(id);break;
    case "save":toggleSave(id);break;
    case "share":openShare(id);break;
    case "sound":openSoundPanel(action.dataset.sound);break;
    case "more":showDetails(id);break;
    case "profile":openUserProfile(action.dataset.uid);break;
    case "follow":toggleFollow(action.dataset.uid);break;
  }
});

function toggleSound(){soundOn=!soundOn;applySound();toast(soundOn?"Sound on":"Sound off");}
function applySound(){
  $("soundBtn").querySelector("use").setAttribute("href",soundOn?"#i-sound":"#i-mute");
  if(soundOn)hideUnmutePill();
  if(activeVideo)activeVideo.muted=!soundOn;
}

function showDetails(id=activeId){
  if(!id){toast("Scroll to a video first");return;}
  const v=allVideos.find(x=>String(x.id)===String(id));
  if(!v){toast("Video not found");return;}
  $("detailsTitle").textContent=v.title||"Untitled";
  $("detailsMeta").textContent="Uploaded "+formatDate(v.created_at)+" by "+nameOf(v.user_id);
  $("detailsDesc").textContent=v.description||"No description.";
  const actions=$("detailsActions");
  const isOwner=currentUser&&v.user_id===currentUser.id;
  if(isOwner){
    actions.innerHTML=`<button class="btn btn-danger btn-block" onclick="deleteVideo('${escapeHTML(v.id)}')">${icon("trash")}Delete video</button>`;
  }else if(currentUser){
    actions.innerHTML=`
      <button class="btn btn-ghost btn-block" onclick="reportVideo('${escapeHTML(v.id)}')">${icon("flag")}Report</button>
      <button class="btn btn-danger btn-block" onclick="blockUser('${escapeHTML(v.user_id)}');closeModal('detailsModal');">${icon("block")}Block ${escapeHTML(nameOf(v.user_id))}</button>`;
  }else actions.innerHTML="";
  openModal("detailsModal");
}

// ---------- Likes ----------
function updateLikeUI(){
  document.querySelectorAll(".short").forEach(s=>{
    const id=s.dataset.id,b=s.querySelector("[data-action=like]");
    if(!b)return;
    b.classList.toggle("liked",liked.has(id));
    b.setAttribute("aria-pressed",String(liked.has(id)));
    const c=b.querySelector(".count"); if(c)c.textContent=fmt(stats[id]?.likes||0);
  });
}
function bumpEl(el){
  if(!el)return;
  el.classList.remove("bump");void el.offsetWidth;el.classList.add("bump");
}
function spawnRingBurst(id){
  sectionsOf(id).forEach(s=>{
    const wrap=s.querySelector("[data-action=like] .action-icon");
    if(!wrap)return;
    const ring=document.createElement("span");ring.className="ring-burst";
    wrap.appendChild(ring);setTimeout(()=>ring.remove(),480);
    bumpEl(s.querySelector("[data-action=like] .count"));
  });
}
function setLike(id,on){
  const st=stats[id]||(stats[id]={likes:0,comments:0});
  if(on){liked.add(id);st.likes++;spawnRingBurst(id);buzz(10);}
  else{liked.delete(id);st.likes=Math.max(0,st.likes-1);}
  updateLikeUI();
}
async function toggleLike(id){
  if(!currentUser){openAuth();setMessage("authMessage","Sign in to like videos.");return;}
  if(!db)return;
  const on=!liked.has(id);
  setLike(id,on);
  const {error}=await (on
    ?db.from("likes").insert({user_id:currentUser.id,video_id:id})
    :db.from("likes").delete().eq("user_id",currentUser.id).eq("video_id",id));
  if(error){setLike(id,!on);toast("Couldn't update like");}
}

// ---------- Saved ----------
async function loadMySaved(){
  saved.clear();
  if(!currentUser||!db)return;
  try{
    const {data}=await db.from("saved").select("video_id").eq("user_id",currentUser.id);
    (data||[]).forEach(r=>saved.add(String(r.video_id)));
  }catch{}
}
function updateSaveUI(id,on){
  sectionsOf(id).forEach(s=>{
    const btn=s.querySelector("[data-action=save]");
    if(btn){btn.classList.toggle("saved",on);btn.setAttribute("aria-pressed",String(on));}
  });
}
async function toggleSave(id){
  if(!currentUser){openAuth();setMessage("authMessage","Sign in to save videos.");return;}
  if(!db)return;
  const on=!saved.has(id);
  if(on)saved.add(id);else saved.delete(id);
  updateSaveUI(id,on);
  if(on)buzz(10);
  try{
    const {error}=await (on
      ?db.from("saved").insert({user_id:currentUser.id,video_id:id})
      :db.from("saved").delete().eq("user_id",currentUser.id).eq("video_id",id));
    if(error)throw error;
    toast(on?"Saved to bookmarks":"Removed from bookmarks");
  }catch{
    if(on)saved.delete(id);else saved.add(id);
    updateSaveUI(id,!on);
    toast("Couldn't update bookmark");
  }
}

// ---------- Following ----------
// People who follow you: their Follow buttons say "Follow back".
const followsMe=new Set();
const followLabel=uid=>following.has(uid)?"Following":followsMe.has(uid)?"Follow back":"Follow";
async function loadMyFollowing(){
  following.clear();followsMe.clear();
  if(!currentUser||!db)return;
  try{
    const [mine,fans]=await Promise.all([
      db.from("follows").select("following_id").eq("follower_id",currentUser.id),
      db.from("follows").select("follower_id").eq("following_id",currentUser.id)
    ]);
    (mine.data||[]).forEach(r=>following.add(r.following_id));
    (fans.data||[]).forEach(r=>followsMe.add(r.follower_id));
  }catch{}
}
function updateFollowUI(uid,on){
  document.querySelectorAll(`[data-action=follow][data-uid="${CSS.escape(uid)}"]`).forEach(btn=>{
    if(btn.classList.contains("plusdot")){btn.hidden=on;return;}
    btn.classList.toggle("following",on);
    btn.textContent=followLabel(uid);
  });
}
async function toggleFollow(uid){
  if(!currentUser){openAuth();return;}
  if(uid===currentUser.id)return;
  if(!db)return;
  const on=!following.has(uid);
  if(on)following.add(uid);else following.delete(uid);
  updateFollowUI(uid,on);
  if(on)buzz(8);
  try{
    const {error}=await (on
      ?db.from("follows").insert({follower_id:currentUser.id,following_id:uid})
      :db.from("follows").delete().eq("follower_id",currentUser.id).eq("following_id",uid));
    if(error)throw error;
  }catch{
    if(on)following.delete(uid);else following.add(uid);
    updateFollowUI(uid,!on);
    toast("Couldn't update follow");
  }
}

// ---------- Blocks ----------
async function loadMyBlocks(){
  blocked.clear();
  if(!currentUser||!db)return;
  try{
    const {data}=await db.from("blocks").select("blocked_id").eq("blocker_id",currentUser.id);
    (data||[]).forEach(r=>blocked.add(r.blocked_id));
  }catch{}
}
async function blockUser(uid){
  if(!currentUser||!db)return;
  if(!confirm("Block this user? Their videos and comments will be hidden from you."))return;
  try{
    const {error}=await db.from("blocks").insert({blocker_id:currentUser.id,blocked_id:uid});
    if(error&&error.code!=="23505")throw error;
    blocked.add(uid);
    allVideos=allVideos.filter(v=>v.user_id!==uid);
    renderFeed();
    if(!allVideos.length)showEmpty("Nothing here yet","Videos you and others upload will appear here.");
    toast("User blocked");
  }catch{toast("Couldn't block user");}
}

// ---------- Reports ----------
function reportVideo(id){openReport("video",id);}
// kind: video | comment | message | profile. preview: the text being reported, shown so it's clear which one.
function openReport(kind,id,preview=""){
  if(!currentUser){openAuth();return;}
  reportTarget={kind,id};
  $("reportForm").reset();
  $("reportTitle").textContent={video:"Report video",comment:"Report comment",message:"Report message",profile:"Report account"}[kind];
  $("reportPreview").textContent=preview;$("reportPreview").hidden=!preview;
  document.querySelectorAll("#reportForm [data-for]").forEach(o=>{o.hidden=o.dataset.for!==kind;});
  closeModal("detailsModal");
  openModal("reportModal");
}
$("reportForm").addEventListener("submit",async e=>{
  e.preventDefault();
  if(!db||!currentUser||!reportTarget)return;
  const reason=new FormData(e.target).get("reason");
  if(!reason)return;
  const {kind,id}=reportTarget;
  try{
    // The database fills in who it's about and keeps a copy of the reported text.
    const {error}=await db.from("reports").insert({reporter_id:currentUser.id,[kind+"_id"]:id,reason:String(reason).slice(0,500)});
    if(error)throw error;
    closeModal("reportModal");
    toast("Report sent. Thank you.");
  }catch(err){toast(/too many/i.test(err.message)?"You've sent a lot of reports. Try again later.":"Couldn't send report");}
  reportTarget=null;
});

// ---------- Delete video ----------
async function deleteVideo(id){
  if(!currentUser||!db)return;
  const v=allVideos.find(x=>String(x.id)===String(id));
  if(v&&v.user_id!==currentUser.id)return;
  if(!confirm("Delete this video? This cannot be undone."))return;
  try{
    let error;
    const res=await db.from("videos").update({deleted_at:new Date().toISOString()}).eq("id",id).eq("user_id",currentUser.id);
    error=res.error;
    if(error&&/deleted_at/i.test(error.message||'')){
      const hard=await db.from("videos").delete().eq("id",id);
      error=hard.error;
    }
    if(error)throw error;
    allVideos=allVideos.filter(x=>String(x.id)!==String(id));
    if(String(activeId)===String(id)){playbackRequest++;activeVideo=null;activeId=null;$("seekFill").style.width="0";}
    // Remove the original and any looped copies
    sectionsOf(id).forEach(s=>{if(observer)observer.unobserve(s);s.remove();});
    document.querySelectorAll(".short").forEach((s,i)=>{s.dataset.index=i;});
    closeModal("detailsModal");closeModal("manageModal");
    if(!allVideos.length)showEmpty("No videos yet","Videos you and others upload will appear here.");
    if(location.hash==="#/me")renderProfile(currentUser.id);
    toast("Video deleted");
  }catch(e){toast("Couldn't delete: "+e.message);}
}

// ---------- Comments ----------
let replyTarget=null; // {parent, to} while replying
function commentHTML(c){
  const mine=currentUser&&c.user_id===currentUser.id;
  const owner=allVideos.find(v=>String(v.id)===String(commentVideo))?.user_id;
  const uid=escapeHTML(c.user_id),reply=!!c.parent_id;
  const to=reply&&c.reply_to?`<span class="c-to"><svg class="i"><use href="#i-reply-to"/></svg><button class="c-user" data-user="${escapeHTML(c.reply_to)}">${escapeHTML(nameOf(c.reply_to))}</button></span>`:"";
  return `<div class="comment" data-cid="${escapeHTML(c.id)}" data-uid="${uid}"><button class="c-user" data-user="${uid}" aria-label="${escapeHTML(nameOf(c.user_id))}">${avatarHTML(profiles[c.user_id],reply?"sm":"md")}</button>
    <div class="comment-body"><div class="comment-head"><button class="c-user" data-user="${uid}">${escapeHTML(shownName(c.user_id))}</button>${c.user_id===owner?` <span class="creator-tag">Creator</span>`:""}${to}</div>
    <div class="comment-text" data-body="${escapeHTML(c.body)}">${captionHTML(c.body)}</div>
    ${c.image_path||c.gif_url?`<img class="comment-img" src="${escapeHTML(c.image_path?commentImageURL(c.image_path):c.gif_url)}" alt="GIF from ${escapeHTML(nameOf(c.user_id))}" loading="lazy" data-full="${escapeHTML(c.image_path?commentImageURL(c.image_path,true):c.gif_url)}">`:""}
    <div class="comment-meta">${timeAgo(c.created_at)}${c.edited_at?`<span class="comment-edited">Edited</span>`:""}${votesHTML(c)}${heartHTML(c,owner)}${reply&&mine?"":`<button data-reply>Reply</button>`}${!reply&&currentUser&&owner===currentUser.id?`<button data-pin>Pin</button>`:""}${mine?`<button data-edit="${escapeHTML(c.id)}">Edit</button>`:""}${mine||(currentUser&&owner===currentUser.id)?`<button class="comment-del" data-del="${escapeHTML(c.id)}">Delete</button>`:""}${currentUser&&!mine?`<button class="comment-report" data-report-c="${escapeHTML(c.id)}">Report</button>`:""}</div>
    ${reply?"":`<div class="replies" hidden></div><button class="replies-toggle" type="button" aria-expanded="false" hidden><svg class="i"><use href="#i-chev-down"/></svg><span></span></button>`}</div></div>`;
}
// Comment votes: the like count is public, dislikes only change your own button.
const myVotes={};
function votesHTML(c){
  const v=myVotes[c.id]||0,n=c.likes||0;
  return `<span class="c-votes" data-likes="${n}"><button class="c-vote" type="button" data-vote="1" aria-pressed="${v===1}" aria-label="Like this comment${n?`, ${fmt(n)} like${n===1?"":"s"}`:""}">${icon("thumb-up")}<span>${n?fmt(n):""}</span></button><button class="c-vote" type="button" data-vote="-1" aria-pressed="${v===-1}" aria-label="Dislike this comment">${icon("thumb-down")}</button></span>`;
}
function setVotes(el,c){
  const box=el.querySelector(":scope > .comment-body > .comment-meta .c-votes");
  if(box)box.outerHTML=votesHTML(c);
}
// Creator heart: the creator's avatar with a small heart, like YouTube. The creator can toggle it.
function heartHTML(c,owner){
  const on=!!c.hearted_at,badge=`${avatarHTML(profiles[owner],"sm")}<i>${icon("heart-small")}</i>`;
  if(currentUser&&owner===currentUser.id)
    return `<button class="c-heart" data-heart="${on?"on":"off"}" type="button" aria-pressed="${on}" aria-label="${on?"Remove your heart":"Heart this comment"}" title="${on?"Remove your heart":"Heart this comment"}">${on?badge:icon("heart-small")}</button>`;
  return on?`<span class="c-heart" role="img" aria-label="Hearted by the creator" title="Hearted by ${escapeHTML(nameOf(owner))}">${badge}</span>`:"";
}
function setHeart(el,c){
  const meta=el.querySelector(":scope > .comment-body > .comment-meta"),owner=commentOwnerVideo()?.user_id;
  meta?.querySelector(".c-heart")?.remove();
  const html=heartHTML(c,owner);
  if(html)meta?.querySelector(".c-votes")?.insertAdjacentHTML("afterend",html);
}
const commentOwnerVideo=()=>allVideos.find(v=>String(v.id)===String(commentVideo));
// Puts the pinned comment first with its label, and sets every Pin button's text.
function applyPin(){
  const list=$("commentList"),pid=commentOwnerVideo()?.pinned_comment_id;
  list.querySelectorAll(".c-pin").forEach(el=>el.remove());
  list.querySelectorAll(":scope > .comment").forEach(t=>{
    const on=!!pid&&t.dataset.cid===String(pid);
    const b=t.querySelector(":scope > .comment-body > .comment-meta [data-pin]");if(b)b.textContent=on?"Unpin":"Pin";
    if(on){t.querySelector(".comment-body").insertAdjacentHTML("afterbegin",`<div class="c-pin">${icon("pin")}Pinned by creator</div>`);list.prepend(t);}
  });
}
const toEl=html=>{const w=document.createElement("div");w.innerHTML=html;return w.firstElementChild;};
const threadOf=id=>$("commentList").querySelector(`:scope > .comment[data-cid="${CSS.escape(String(id))}"]`);
function setReplies(thread,open){
  const box=thread.querySelector(".replies"),t=thread.querySelector(".replies-toggle"),n=box.children.length;
  if(open!==undefined)box.hidden=!open;
  t.hidden=!n;t.setAttribute("aria-expanded",String(!box.hidden));
  t.querySelector("span").textContent=box.hidden?`View ${n} ${n===1?"reply":"replies"}`:"Hide replies";
}
function setCommentsTitle(){
  const n=$("commentList").querySelectorAll(".comment").length;
  $("commentsTitle").textContent=n?`${fmt(n)} comment${n===1?"":"s"}`:"Comments";
}
// Adds a comment or reply to the open sheet. Returns its element.
function placeComment(c,scroll){
  const list=$("commentList");
  if(list.querySelector(".search-empty"))list.innerHTML="";
  const old=list.querySelector(`.comment[data-cid="${CSS.escape(String(c.id))}"]`);
  if(old)return old;
  const el=toEl(commentHTML(c));
  if(c.parent_id){
    const thread=threadOf(c.parent_id);if(!thread)return null;
    thread.querySelector(".replies").appendChild(el);
    setReplies(thread,scroll?true:undefined);
  }else list.appendChild(el);
  if(scroll){el.scrollIntoView({block:"nearest"});el.classList.add("flash");}
  setCommentsTitle();
  return el;
}
// ---------- GIFs and pictures in comments ----------
// Stored on Cloudinary and sent as WebP (animated for GIFs, about 5x smaller). Not f_auto: it picks animated
// AVIF for GIFs, which Cloudinary can't produce with these settings.
function commentImageURL(path,full){return `https://res.cloudinary.com/${CLOUDINARY_CLOUD}/image/upload/${full?"":"c_limit,w_480,h_480/"}f_webp,fl_awebp,q_auto/${path}`;}
let commentImage=null;
function updateCommentSend(){$("commentSend").disabled=!$("commentInput").value.trim()&&!commentImage;}
function pickCommentImage(){
  if(!currentUser){closeModal("commentsModal");openAuth();setMessage("authMessage","Sign in to comment.");return;}
  $("commentImageFile").click();
}
function clearCommentImage(){
  if(commentImage?.file)URL.revokeObjectURL(commentImage.preview);
  commentImage=null;$("commentAttach").hidden=true;$("commentImageFile").value="";
  updateCommentSend();
}
$("commentImageFile").addEventListener("change",e=>{
  const f=e.target.files[0];if(!f)return;
  if(!/^image\/(gif|png|jpeg|webp)$/.test(f.type)){toast("Pick a GIF, PNG, JPG or WebP");e.target.value="";return;}
  if(f.size>10*1024*1024){toast("GIFs must be under 10 MB");e.target.value="";return;}
  clearCommentImage();
  commentImage={file:f,preview:URL.createObjectURL(f)};
  $("commentAttachImg").src=commentImage.preview;$("commentAttach").hidden=false;
  updateCommentSend();$("commentInput").focus();
});
// GIF library (KLIPY) through our small Render service (gif-proxy/), which keeps the KLIPY key secret.
const GIF_API="https://myfyp-gifs.onrender.com";
const KLIPY_URL=/^https:\/\/([a-z0-9-]+\.)*klipy\.com\//;
let gifTimer=0,gifReq=0,gifPage=1,gifHasNext=false,gifLoading=false,gifTarget="comment";
// One picker, used by comments and DMs: it moves to sit above whichever box opened it.
function toggleGifPicker(target="comment"){(!$("gifPicker").hidden&&gifTarget===target)?closeGifPicker():openGifPicker(target);}
function openGifPicker(target="comment"){
  if(!currentUser){closeModal("commentsModal");openAuth();setMessage("authMessage","Sign in to comment.");return;}
  gifTarget=target;
  const p=$("gifPicker");
  (target==="dm"?$("chatEditing"):$("commentAttach")).before(p);
  p.querySelector(".gif-picker-foot").hidden=target==="dm";
  p.hidden=false;
  $("gifQuery").value="";loadGifs(true);$("gifQuery").focus();
}
function closeGifPicker(){$("gifPicker").hidden=true;}
function uploadOwnGif(){closeGifPicker();pickCommentImage();}
// Each KLIPY result has file.{hd,md,sm,xs}.{webp,gif,mp4}; small for the grid, medium for the comment.
function gifFile(it,sizes){
  for(const s of sizes){const f=it.file?.[s],v=f?.webp||f?.gif;if(v?.url)return v;}
  return null;
}
function gifTile(it){
  const thumb=gifFile(it,["sm","xs","md"]),pick=gifFile(it,["md","sm","hd"]);
  if(!thumb||!pick||!KLIPY_URL.test(pick.url))return "";
  return `<button class="gif-item" type="button" data-gif="${escapeHTML(pick.url)}" aria-label="${escapeHTML(it.title||"GIF")}"><img src="${escapeHTML(thumb.url)}" alt="" loading="lazy"${thumb.width?` width="${+thumb.width}" height="${+thumb.height}"`:""}></button>`;
}
async function loadGifs(reset){
  const q=$("gifQuery").value.trim(),grid=$("gifGrid");
  if(reset){gifPage=1;grid.scrollTop=0;grid.innerHTML=`<p class="gif-note">Loading…</p>`;}
  const req=++gifReq;gifLoading=true;
  const params=new URLSearchParams({page:gifPage,cid:currentUser?.id||""});
  if(q)params.set("q",q);
  // The free Render service sleeps when idle; say so if it takes a while to answer.
  const slow=setTimeout(()=>{if(req===gifReq&&reset)grid.innerHTML=`<p class="gif-note">Waking up the GIF library, this can take up to a minute…</p>`;},3000);
  let items=null,off=false;
  try{
    const r=await fetch(`${GIF_API}/gifs?${params}`);
    off=r.status===503;
    const j=await r.json();
    if(r.ok){items=j?.data?.data||[];gifHasNext=!!j?.data?.has_next;}
  }catch{}
  clearTimeout(slow);
  gifLoading=false;
  if(req!==gifReq)return;
  if(reset)grid.innerHTML="";
  if(items===null){if(reset)grid.innerHTML=`<p class="gif-note">${off?"GIF search isn't switched on yet. You can still upload your own.":"Couldn't reach the GIF library. Try again in a moment."}</p>`;return;}
  const html=items.map(gifTile).join("");
  if(reset&&!html){grid.innerHTML=`<p class="gif-note">No GIFs found${q?` for "${escapeHTML(q)}"`:""}.</p>`;return;}
  grid.insertAdjacentHTML("beforeend",html);
}
$("gifQuery").addEventListener("input",()=>{clearTimeout(gifTimer);gifTimer=setTimeout(()=>loadGifs(true),300);});
$("gifGrid").addEventListener("scroll",e=>{
  const g=e.target;
  if(gifHasNext&&!gifLoading&&g.scrollTop+g.clientHeight>g.scrollHeight-200){gifPage++;loadGifs(false);}
});
$("gifGrid").addEventListener("click",e=>{
  const b=e.target.closest("[data-gif]");if(!b)return;
  if(gifTarget==="dm"){closeGifPicker();sendDmGif(b.dataset.gif);return;}
  clearCommentImage();
  commentImage={gifUrl:b.dataset.gif,preview:b.dataset.gif};
  $("commentAttachImg").src=b.dataset.gif;$("commentAttach").hidden=false;
  closeGifPicker();updateCommentSend();$("commentInput").focus();
});
async function uploadCommentImage(file){
  const sig=await media("sign_image",{size:file.size,type:file.type});
  const res=await xhrUpload(file,sig.url,sig.fields,()=>{},{});
  return res.public_id;
}
function clearReply(){replyTarget=null;$("replyingBar").hidden=true;$("commentInput").placeholder="Add a comment…";}
function bumpComments(id,d){
  const st=stats[id]||(stats[id]={likes:0,comments:0});
  st.comments=Math.max(0,st.comments+d);
  sectionsOf(id).forEach(s=>{
    const el=s.querySelector(".comment-count");
    if(el){el.textContent=fmt(st.comments);if(d>0)bumpEl(el);}
  });
}
async function openComments(id){
  if(!db)return;
  fetch(`${GIF_API}/health`).catch(()=>{}); // wake the sleeping GIF service before anyone taps GIF
  commentVideo=id;
  const list=$("commentList");
  list.innerHTML=`<div class="search-empty">Loading…</div>`;
  $("commentsTitle").textContent="Comments";
  $("commentInput").value="";clearCommentImage();clearReply();closeGifPicker();
  openModal("commentsModal");
  const {data:rows,error}=await db.from("comments").select("*").eq("video_id",id).order("created_at",{ascending:true});
  if(commentVideo!==id)return;
  if(error){list.innerHTML=`<div class="search-empty">${escapeHTML(error.message)}</div>`;return;}
  const data=(rows||[]).filter(c=>!blocked.has(c.user_id));
  const missing=[...new Set(data.flatMap(c=>[c.user_id,c.reply_to]).concat(commentOwnerVideo()?.user_id).filter(Boolean))].filter(u=>!profiles[u]);
  if(missing.length){
    const {data:p}=await db.from("profiles").select("*").in("id",missing);
    (p||[]).forEach(r=>{profiles[r.id]=r;});
  }
  if(currentUser&&data.length){
    const {data:votes}=await db.from("comment_votes").select("comment_id,value").in("comment_id",data.map(c=>c.id));
    (votes||[]).forEach(v=>{myVotes[v.comment_id]=v.value;});
  }
  if(commentVideo!==id)return;
  list.innerHTML="";
  data.filter(c=>!c.parent_id).forEach(c=>list.appendChild(toEl(commentHTML(c))));
  data.filter(c=>c.parent_id).forEach(c=>{const t=threadOf(c.parent_id);if(t)t.querySelector(".replies").appendChild(toEl(commentHTML(c)));});
  list.querySelectorAll(":scope > .comment").forEach(t=>setReplies(t));
  applyPin();
  if(!data.length)list.innerHTML=`<div class="search-empty"><strong>No comments yet</strong>Start the conversation.</div>`;
  setCommentsTitle();
  list.scrollTop=list.scrollHeight;

  // Realtime
  if(db){
    if(commentChannel)db.removeChannel(commentChannel);
    commentChannel=db.channel(`comments:${id}`)
      .on("postgres_changes",{event:"INSERT",schema:"public",table:"comments",filter:`video_id=eq.${id}`},payload=>{
        const c=payload.new;
        if(currentUser&&c.user_id===currentUser.id)return;
        if(blocked.has(c.user_id))return;
        (async()=>{
          const need=[c.user_id,c.reply_to].filter(u=>u&&!profiles[u]);
          if(need.length){
            try{
              const {data:p}=await db.from("profiles").select("*").in("id",need);
              (p||[]).forEach(r=>{profiles[r.id]=r;});
            }catch{}
          }
          if(placeComment(c,false))bumpComments(id,1);
        })();
      })
      .on("postgres_changes",{event:"UPDATE",schema:"public",table:"comments",filter:`video_id=eq.${id}`},({new:c})=>{
        if(!c||blocked.has(c.user_id))return;
        const el=list.querySelector(`.comment[data-cid="${CSS.escape(String(c.id))}"]`);
        if(!el)return;
        const text=el.querySelector(".comment-text");
        if(text){text.dataset.body=c.body;text.innerHTML=captionHTML(c.body);}
        setHeart(el,c);
        setVotes(el,c);
        const meta=el.querySelector(".comment-meta");
        if(meta&&c.edited_at&&!meta.querySelector(".comment-edited")){
          const mark=document.createElement("span");mark.className="comment-edited";mark.textContent="Edited";
          meta.insertBefore(mark,meta.querySelector("[data-reply]"));
        }
      })
      .on("postgres_changes",{event:"DELETE",schema:"public",table:"comments",filter:`video_id=eq.${id}`},({old:c})=>{
        if(!c?.id)return;
        const el=list.querySelector(`.comment[data-cid="${CSS.escape(String(c.id))}"]`);
        if(!el)return;
        const thread=el.parentElement.closest(".comment");
        const removed=1+el.querySelectorAll(".comment").length;
        el.remove();bumpComments(id,-removed);
        if(thread)setReplies(thread);
        setCommentsTitle();
      }).subscribe();
  }
}
$("commentForm").addEventListener("submit",async e=>{
  e.preventDefault();
  const body=$("commentInput").value.trim(),img=commentImage;
  if((!body&&!img)||!db)return;
  if(!currentUser){closeModal("commentsModal");openAuth();setMessage("authMessage","Sign in to comment.");return;}
  const btn=$("commentSend");
  btn.disabled=true;
  const row={video_id:commentVideo,user_id:currentUser.id,body};
  if(img?.gifUrl)row.gif_url=img.gifUrl;
  else if(img){
    try{row.image_path=await uploadCommentImage(img.file);}
    catch(err){btn.disabled=false;toast(err.message||"Couldn't upload that GIF");return;}
  }
  if(replyTarget){row.parent_id=replyTarget.parent;row.reply_to=replyTarget.to;}
  const {data,error}=await db.from("comments").insert(row).select().single();
  btn.disabled=false;
  if(error){toast(/slow down/i.test(error.message||"")?"Slow down a little":/invalid parent/.test(error.message||"")?"That comment was deleted":"Couldn't post comment");return;}
  const el=placeComment(data,true);
  if(!data.parent_id)$("commentList").scrollTop=$("commentList").scrollHeight;
  else if(!el)toast("Reply posted");
  $("commentInput").value="";clearCommentImage();clearReply();closeGifPicker();
  bumpComments(commentVideo,1);
});
$("commentList").addEventListener("click",async e=>{
  const u=e.target.closest("[data-user]");
  if(u){closeModal("commentsModal");openUserProfile(u.dataset.user);return;}
  const pic=e.target.closest(".comment-img");
  if(pic){window.open(pic.dataset.full,"_blank","noopener");return;}
  const vote=e.target.closest("[data-vote]");
  if(vote){
    if(!currentUser){closeModal("commentsModal");openAuth();setMessage("authMessage","Sign in to like comments.");return;}
    const el=vote.closest(".comment"),cid=el.dataset.cid,want=Number(vote.dataset.vote),was=myVotes[cid]||0;
    const now=was===want?0:want; // tapping your current vote again removes it
    const likes=Number(el.querySelector(".c-votes").dataset.likes)+(now===1)-(was===1);
    myVotes[cid]=now;setVotes(el,{id:cid,likes});
    const q=db.from("comment_votes");
    const {error}=!now?await q.delete().eq("comment_id",cid).eq("user_id",currentUser.id)
      :was?await q.update({value:now}).eq("comment_id",cid).eq("user_id",currentUser.id)
      :await q.insert({comment_id:cid,user_id:currentUser.id,value:now});
    if(error){myVotes[cid]=was;setVotes(el,{id:cid,likes:likes-(now===1)+(was===1)});toast("Couldn't save that");}
    return;
  }
  const heart=e.target.closest("button[data-heart]");
  if(heart){
    const el=heart.closest(".comment"),on=heart.dataset.heart!=="on";
    heart.disabled=true;
    const {data,error}=await db.rpc("heart_comment",{cid:el.dataset.cid,hearted:on});
    if(error){heart.disabled=false;toast("Couldn't heart that comment");return;}
    setHeart(el,{hearted_at:data});
    return;
  }
  const pin=e.target.closest("[data-pin]");
  if(pin){
    const v=commentOwnerVideo(),cid=pin.closest(".comment").dataset.cid;
    if(!v||!currentUser||v.user_id!==currentUser.id)return;
    const next=String(v.pinned_comment_id)===cid?null:cid;
    pin.disabled=true;
    const {error}=await db.from("videos").update({pinned_comment_id:next}).eq("id",v.id).eq("user_id",currentUser.id);
    pin.disabled=false;
    if(error){toast("Couldn't pin comment");return;}
    v.pinned_comment_id=next;applyPin();
    if(next)$("commentList").scrollTop=0;
    toast(next?"Comment pinned":"Comment unpinned");
    return;
  }
  const t=e.target.closest(".replies-toggle");
  if(t){const th=t.closest(".comment");setReplies(th,th.querySelector(".replies").hidden);return;}
  const r=e.target.closest("[data-reply]");
  if(r){
    const c=r.closest(".comment"),thread=c.parentElement.closest(".comment")||c;
    replyTarget={parent:thread.dataset.cid,to:c.dataset.uid};
    $("replyingName").textContent=nameOf(c.dataset.uid);$("replyingBar").hidden=false;
    const i=$("commentInput");i.placeholder="Add a reply…";i.focus();
    return;
  }
  const editStart=e.target.closest("[data-edit]");
  if(editStart){
    const comment=editStart.closest(".comment");
    if(!comment||!currentUser||comment.dataset.uid!==currentUser.id)return;
    if(comment.querySelector(".comment-editor"))return;
    const text=comment.querySelector(".comment-text");
    const editor=document.createElement("div");
    editor.className="comment-editor";
    const area=document.createElement("textarea");
    area.maxLength=500;
    area.setAttribute("aria-label","Edit comment");
    area.value=text.dataset.body||"";
    const actions=document.createElement("div");
    actions.className="comment-editor-actions";
    actions.innerHTML='<button type="button" data-edit-cancel>Cancel</button><button type="button" data-edit-save>Save</button>';
    editor.append(area,actions);
    text.after(editor);
    text.hidden=true;
    area.focus();
    area.setSelectionRange(area.value.length,area.value.length);
    return;
  }
  const editCancel=e.target.closest("[data-edit-cancel]");
  if(editCancel){
    const comment=editCancel.closest(".comment");
    comment?.querySelector(".comment-editor")?.remove();
    const text=comment?.querySelector(".comment-text");
    if(text)text.hidden=false;
    return;
  }
  const editSave=e.target.closest("[data-edit-save]");
  if(editSave){
    const comment=editSave.closest(".comment");
    if(!comment||!db||!currentUser||comment.dataset.uid!==currentUser.id)return;
    const area=comment.querySelector(".comment-editor textarea");
    const body=area?.value.trim()||"";
    if(!body||body.length>500){toast("Comments must be 1–500 characters");return;}
    editSave.disabled=true;
    const {data,error}=await db.from("comments").update({body}).eq("id",comment.dataset.cid).eq("user_id",currentUser.id).select("id,body,edited_at").maybeSingle();
    if(error||!data){editSave.disabled=false;toast("Couldn't edit comment");return;}
    const text=comment.querySelector(".comment-text");
    text.dataset.body=data.body;
    text.innerHTML=captionHTML(data.body);
    text.hidden=false;
    comment.querySelector(".comment-editor")?.remove();
    const meta=comment.querySelector(".comment-meta");
    if(data.edited_at&&!meta.querySelector(".comment-edited")){
      const mark=document.createElement("span");
      mark.className="comment-edited";
      mark.textContent="Edited";
      meta.insertBefore(mark,meta.querySelector("[data-reply]"));
    }
    toast("Comment updated");
    return;
  }
  const rc=e.target.closest("[data-report-c]");
  if(rc){openReport("comment",rc.dataset.reportC,rc.closest(".comment")?.querySelector(".comment-text")?.dataset.body||"");return;}
  const b=e.target.closest("[data-del]");
  if(!b||!db||!currentUser)return;
  // Your own comments, or any comment on your video (the database checks which).
  const {data:deleted,error}=await db.from("comments").delete().eq("id",b.dataset.del).select("id");
  if(error||!deleted?.length){toast("Couldn't delete comment");return;}
  const el=b.closest(".comment");if(!el)return;
  const thread=el.parentElement.closest(".comment");
  const gone=1+el.querySelectorAll(".comment").length; // a comment takes its replies with it
  if(replyTarget&&(replyTarget.parent===el.dataset.cid))clearReply();
  const pv=commentOwnerVideo();if(pv&&String(pv.pinned_comment_id)===el.dataset.cid)pv.pinned_comment_id=null;
  el.remove();
  if(thread)setReplies(thread);
  bumpComments(commentVideo,-gone);
  setCommentsTitle();
});

// ---------- Avatar / profile helpers ----------
// People without a photo get the default silhouette.
function avatarHTML(p,cls="md"){
  return `<img class="av ${cls}" src="${escapeHTML(p?.avatar_url||"icons/default-avatar.jpg")}" alt="" decoding="async">`;
}
const nameOf=uid=>"@"+(profiles[uid]?.username||"user");
// Display name when someone set one, otherwise @username.
const shownName=uid=>profiles[uid]?.display_name||nameOf(uid);
function renderAvatarBtn(){
  if(!currentUser)return;
  const me=profiles[currentUser.id]||{username:currentUser.email};
  $("avatarIconWrap").innerHTML=avatarHTML(me,"nav");
}

async function loadMyProfile(){
  if(!currentUser||!db)return;
  const {data}=await db.from("profiles").select("*").eq("id",currentUser.id).maybeSingle();
  if(data)profiles[currentUser.id]=data;
}
async function loadMyLikes(){
  liked.clear();
  if(!currentUser||!db)return;
  const {data}=await db.from("likes").select("video_id").eq("user_id",currentUser.id);
  (data||[]).forEach(r=>liked.add(String(r.video_id)));
}

// ---------- User profile view ----------
function tileHTML(v,showPin=false){
  const views=stats[String(v.id)]?.views||0;
  return `<button class="video-tile" onclick="jumpToVideo('${escapeHTML(v.id)}')" aria-label="${showPin&&v.pinned_at?"Pinned: ":""}${escapeHTML(v.title||"Video")}">
    <img src="${escapeHTML(posterURL(v))}" alt="" loading="lazy">${showPin&&v.pinned_at?`<span class="pin-badge">${icon("pin")}Pinned</span>`:""}
    <span class="views">${icon("play")}${fmt(views)}</span>
  </button>`;
}
const emptyNote=(ico,title,text,extra="")=>`<div class="empty">${icon(ico)}<strong>${title}</strong>${text}${extra}</div>`;
// ---------- Invites ----------
// 4leaf.pages.dev/?invite=<user id>. A new person who signs up through it follows the inviter automatically.
const INVITE_KEY="4leaf_invite",UUID_RE=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function pendingInvite(){try{return localStorage.getItem(INVITE_KEY);}catch{return null;}}
function inviteFriends(){
  if(!currentUser){openAuth();return;}
  const url=`${location.origin}${location.pathname}?invite=${currentUser.id}`;
  const text=`Join me on 4leaf, short videos picked for you`;
  if(navigator.share)navigator.share({title:"4leaf",text,url}).catch(()=>{});
  else navigator.clipboard.writeText(url).then(()=>toast("Invite link copied"),()=>toast(url));
}
async function handleInviteLink(){
  const params=new URLSearchParams(location.search),inv=params.get("invite");
  if(!inv)return;
  params.delete("invite");
  const rest=params.toString();
  history.replaceState(null,"",location.pathname+(rest?"?"+rest:"")+location.hash);
  if(!UUID_RE.test(inv))return;
  if(currentUser){if(inv!==currentUser.id)openUserProfile(inv);return;}
  try{localStorage.setItem(INVITE_KEY,inv);}catch{}
  await needProfiles([inv]);
  openAuth(true);
}
// Called once the signed-in person has a profile (new sign-ups get one on the welcome screen).
async function applyInvite(){
  const inv=pendingInvite();
  if(!inv||!currentUser||!profiles[currentUser.id])return;
  try{localStorage.removeItem(INVITE_KEY);}catch{}
  if(inv!==currentUser.id&&!following.has(inv)&&!blocked.has(inv))await toggleFollow(inv);
}
function shareProfile(uid){
  const url=location.origin+location.pathname+"#/u/"+uid;
  if(navigator.share)navigator.share({url}).catch(()=>{});
  else navigator.clipboard.writeText(url).then(()=>toast("Profile link copied"),()=>toast(url));
}
const gridNote=text=>`<p class="grid-note">${text}</p>`;
function openUserProfile(uid){if(uid)go(currentUser&&uid===currentUser.id?"#/me":"#/u/"+encodeURIComponent(uid));}
async function renderProfile(uid){
  if(!db||!uid)return;
  if(!profiles[uid]){
    try{
      const {data}=await db.from("profiles").select("*").eq("id",uid).maybeSingle();
      if(data)profiles[uid]=data;
    }catch{}
  }
  const p=profiles[uid]||{username:"user"};
  const mine=currentUser&&currentUser.id===uid;
  const isFollowing=following.has(uid);
  const u=escapeHTML(uid);
  $("userProfileAvatar").innerHTML=avatarHTML(p,"lg");
  $("userProfileName").textContent=p.display_name||"@"+p.username;
  $("userProfileHandle").textContent="@"+p.username;$("userProfileHandle").hidden=!p.display_name;
  $("settingsLink").hidden=!mine;
  $("userProfileMeta").innerHTML="";
  $("userProfileBio").innerHTML=captionHTML(p.bio||"");$("userProfileBio").hidden=!p.bio;
  const links=(p.links||[]).filter(safeLink);
  $("userProfileLinks").innerHTML=links.map(l=>`<a class="prof-link" href="${escapeHTML(l)}" target="_blank" rel="noopener noreferrer nofollow ugc" title="${escapeHTML(l)}">${icon("link")}${escapeHTML(linkLabel(l))}</a>`).join("");
  $("userProfileLinks").hidden=!links.length;
  $("userProfileActions").dataset.uid=uid;
  $("userProfileActions").innerHTML=(mine
    ?`<a class="btn btn-ghost" href="#/settings">Edit profile</a><button class="btn btn-sun" onclick="inviteFriends()">${icon("users")}Invite friends</button>`
    :currentUser?`<button class="btn ${isFollowing?"btn-ghost following":"btn-sun"}" data-action="follow" data-uid="${u}" onclick="toggleFollow('${u}')">${followLabel(uid)}</button>`
    :`<button class="btn btn-sun" onclick="openAuth()">Follow</button>`)
    +`<button class="btn btn-ghost" onclick="shareProfile('${u}')">Share profile</button>`
    +(currentUser&&!mine?`<button class="btn btn-ghost icon-only" onclick="openReport('profile','${u}','@${escapeHTML(p.username)}')" aria-label="Report @${escapeHTML(p.username)}" title="Report">${icon("flag")}</button><button class="btn btn-ghost icon-only" onclick="blockUser('${u}');go('#/')" aria-label="Block @${escapeHTML(p.username)}" title="Block">${icon("block")}</button>`:"");
  if(currentUser&&!mine&&isFollowing)db.from("follows").select("*",{count:"exact",head:true}).eq("follower_id",uid).eq("following_id",currentUser.id).then(r=>{
    const box=$("userProfileActions");
    if(!r.count||box.dataset.uid!==uid||blocked.has(uid)||box.querySelector(".dm-btn"))return;
    box.querySelector("[data-action=follow]")?.insertAdjacentHTML("afterend",`<a class="btn btn-ghost dm-btn" href="#/dm/${encodeURIComponent(uid)}">${icon("send")}DM</a>`);
  },()=>{});
  const grid=$("userProfileGrid");
  grid.innerHTML=gridNote("Loading videos…");
  const count=q=>q.then(r=>r.count||0).catch(()=>0);
  const [followers,followingCount,res]=await Promise.all([
    count(db.from("follows").select("*",{count:"exact",head:true}).eq("following_id",uid)),
    count(db.from("follows").select("*",{count:"exact",head:true}).eq("follower_id",uid)),
    liveVideos(()=>db.from("videos").select("*").eq("user_id",uid).order("created_at",{ascending:false})).catch(()=>({error:true}))
  ]);
  // Pinned videos first (newest pin first), then everything else newest first.
  const videos=(res.data||[]).sort((a,b)=>(!!b.pinned_at-!!a.pinned_at)||String(b.pinned_at||"").localeCompare(String(a.pinned_at||"")));
  profileVideos=videos;
  if(videos.length)await loadExtrasFor(videos);
  if(location.hash.indexOf(uid)<0&&!(mine&&location.hash==="#/me"))return; // navigated away meanwhile
  const totalLikes=videos.reduce((s,v)=>s+(stats[String(v.id)]?.likes||0),0);
  const stat=(n,label)=>`<div><b>${fmt(n)}</b><small>${label}</small></div>`;
  $("userProfileMeta").innerHTML=stat(followingCount,"Following")+stat(followers,followers===1?"Follower":"Followers")+stat(totalLikes,totalLikes===1?"Like":"Likes");
  if(res.error&&!videos.length){grid.innerHTML=emptyNote("search-x","Couldn't load videos","Check your connection and try again.");return;}
  grid.innerHTML=videos.length?videos.map(v=>mine?`<div class="tile-wrap">${tileHTML(v,true)}<button class="tile-more" onclick="openManage('${escapeHTML(v.id)}')" aria-label="Edit or delete">${icon("more")}</button></div>`:tileHTML(v,true)).join("")
    :mine?emptyNote("film","Share your first video","Your posts will show up here.",`<a class="btn btn-sun" href="#/upload">Upload</a>`)
    :emptyNote("film","No posts yet","When they post, you'll see it here.");
}


// ---------- Profile links ----------
const LINK_SITES=[["youtube.com","YouTube"],["youtu.be","YouTube"],["instagram.com","Instagram"],["tiktok.com","TikTok"],["x.com","X"],["twitter.com","X"],["twitch.tv","Twitch"],["spotify.com","Spotify"],["soundcloud.com","SoundCloud"],["discord.gg","Discord"],["discord.com","Discord"],["snapchat.com","Snapchat"],["pinterest.com","Pinterest"],["github.com","GitHub"],["roblox.com","Roblox"]];
function safeLink(l){try{const u=new URL(l);return /^https?:$/.test(u.protocol)&&l.length<=200;}catch{return false;}}
function linkLabel(l){
  const u=new URL(l),host=u.hostname.replace(/^www\.|^m\./,"");
  const site=LINK_SITES.find(([d])=>host===d||host.endsWith("."+d));
  const handle=u.pathname.split("/").find(x=>x.startsWith("@"));
  return site?(handle?`${site[1]} ${decodeURIComponent(handle)}`:site[1]):host;
}
function addLinkInput(value){
  if($("profileLinks").children.length>=5)return;
  $("profileLinks").insertAdjacentHTML("beforeend",`<div class="link-input"><input class="input" type="url" inputmode="url" maxlength="200" autocomplete="url" placeholder="youtube.com/@yourname" aria-label="Link" value="${escapeHTML(value)}"><button class="icon-btn" type="button" aria-label="Remove link" onclick="this.parentNode.remove();syncLinkAdd()">${icon("x")}</button></div>`);
  syncLinkAdd();
  if(!value)$("profileLinks").lastElementChild.querySelector("input").focus();
}
function syncLinkAdd(){$("profileLinkAdd").hidden=$("profileLinks").children.length>=5;}
// "youtube.com/@me" -> "https://youtube.com/@me"; throws with a readable message on a bad one.
function readLinkInputs(){
  return [...$("profileLinks").querySelectorAll("input")].map(i=>i.value.trim()).filter(Boolean).map(v=>{
    const l=/^https?:\/\//i.test(v)?v:"https://"+v;
    if(!safeLink(l)||/[\s<>"]/.test(l)||!new URL(l).hostname.includes("."))throw new Error(`"${v}" doesn't look like a web link.`);
    return l;
  });
}

// ---------- Saved list ----------
function openSaved(){go("#/saved");}
let savedSeg="saved";
function setSavedSeg(seg){
  savedSeg=seg;
  document.querySelectorAll("[data-seg]").forEach(b=>b.setAttribute("aria-selected",String(b.dataset.seg===seg)));
  renderSaved();
}
async function renderSaved(){
  if(!currentUser||!db)return;
  const seg=savedSeg,grid=$("savedGrid");
  grid.innerHTML=gridNote("Loading…");
  const empty=seg==="saved"
    ?emptyNote("bookmark","No bookmarks yet","Tap the bookmark on any video to keep it here.")
    :seg==="history"?emptyNote("history","Nothing watched yet","Videos you watch show up here, newest first.")
    :emptyNote("like","No liked videos yet","Double-tap a video or hit the heart to like it.");
  try{
    if(seg==="history")flushWatch(); // include the video playing right now
    // History comes from the watch records the For You ranking already keeps.
    const {data,error}=await(seg==="history"
      ?db.from("watches").select("video_id").eq("user_id",currentUser.id).order("updated_at",{ascending:false}).limit(120)
      :db.from(seg==="saved"?"saved":"likes").select("video_id, created_at").eq("user_id",currentUser.id).order("created_at",{ascending:false}));
    if(error)throw error;
    const ids=(data||[]).map(r=>r.video_id);
    let ordered=[];
    if(ids.length){
      const {data:videos}=await liveVideos(()=>db.from("videos").select("*").in("id",ids));
      const byId=Object.fromEntries((videos||[]).map(v=>[v.id,v]));
      ordered=ids.map(id=>byId[id]).filter(Boolean);
      await loadExtrasFor(ordered);
    }
    if(seg!==savedSeg)return;
    grid.innerHTML=ordered.length?ordered.map(tileHTML).join(""):empty;
  }catch{
    if(seg===savedSeg)grid.innerHTML=emptyNote("search-x","Couldn't load videos","Check your connection and try again.");
  }
}

async function jumpToVideo(id){
  if(document.body.dataset.page!=="feed")go("#/");
  const index=allVideos.findIndex(v=>String(v.id)===String(id));
  if(index>=0){
    const target=document.querySelectorAll(".short")[index];
    if(target)target.scrollIntoView({behavior:"smooth"});
    return;
  }
  // Not in current feed — fetch and prepend
  try{
    const {data:rows}=await liveVideos(()=>db.from("videos").select("*").eq("id",id).limit(1));
    const data=rows&&rows[0];
    if(!data){toast("Video unavailable");return;}
    if(!profiles[data.user_id]){
      const {data:p}=await db.from("profiles").select("*").eq("id",data.user_id).maybeSingle();
      if(p)profiles[p.id]=p;
    }
    if(!stats[String(data.id)]){
      const {data:s}=await db.from("video_stats").select("*").eq("video_id",data.id).maybeSingle();
      if(s)stats[String(data.id)]={likes:s.likes,comments:s.comments,views:s.views||0};
    }
    await loadSoundSources([data]);
    $("empty").hidden=true;
    allVideos.unshift(data);
    document.querySelectorAll(".short").forEach(s=>{s.dataset.index=Number(s.dataset.index)+1;});
    const feed=$("feed");
    feed.insertAdjacentHTML("afterbegin",sectionHTML(data,0));
    const newSection=feed.querySelector(`.short[data-id="${CSS.escape(id)}"]`);
    if(observer&&newSection)observer.observe(newSection);
    if(newSection)newSection.scrollIntoView({behavior:"smooth"});
  }catch{toast("Couldn't load video");}
}

// ---------- Edit or delete your own video ----------
let profileVideos=[],manageId=null;
function openManage(id){
  const v=profileVideos.find(x=>String(x.id)===String(id))||allVideos.find(x=>String(x.id)===String(id));
  if(!v)return;
  manageId=String(v.id);
  $("manageThumb").src=posterURL(v);
  $("manageCaption").value=v.title||"";
  $("manageCount").textContent=`${(v.title||"").length}/160`;
  setMessage("manageStatus","");
  setPinButton(!!v.pinned_at);
  openModal("manageModal");
}
$("manageForm").addEventListener("submit",async e=>{
  e.preventDefault();
  const title=$("manageCaption").value.trim();
  if(!title||!manageId||!currentUser)return;
  const btn=$("manageSave");setBusy(btn,true);
  const {error}=await db.from("videos").update({title}).eq("id",manageId).eq("user_id",currentUser.id);
  setBusy(btn,false);
  if(error){setMessage("manageStatus","Couldn't save: "+error.message,"error");return;}
  [...allVideos,...profileVideos].forEach(v=>{if(String(v.id)===manageId)v.title=title;});
  sectionsOf(manageId).forEach(s=>{const t=s.querySelector(".short-title");if(t)t.innerHTML=captionHTML(title);});
  closeModal("manageModal");toast("Caption saved");
});
$("manageDelete").addEventListener("click",()=>{if(manageId)deleteVideo(manageId);});
function setPinButton(on){$("managePin").innerHTML=on?`${icon("pin")}Unpin from profile`:`${icon("pin")}Pin to profile`;$("managePin").dataset.on=on?"1":"";}
$("managePin").addEventListener("click",async()=>{
  if(!manageId||!currentUser)return;
  const btn=$("managePin"),on=!btn.dataset.on;
  setBusy(btn,true);
  const {data,error}=await db.from("videos").update({pinned_at:on?new Date().toISOString():null}).eq("id",manageId).eq("user_id",currentUser.id).select("pinned_at").maybeSingle();
  setBusy(btn,false);
  if(error){setMessage("manageStatus",/up to 3/.test(error.message)?"You can pin up to 3 videos. Unpin one first.":"Couldn't update: "+error.message,"error");return;}
  [...allVideos,...profileVideos].forEach(v=>{if(String(v.id)===manageId)v.pinned_at=data?.pinned_at||null;});
  closeModal("manageModal");toast(on?"Pinned to your profile":"Unpinned");
  if(document.body.dataset.page==="profile")renderProfile(currentUser.id);
});

// ---------- Inbox ----------
let inboxChannel=null;
// The bell shows unread activity plus unread DMs; the DMs tab shows DMs only.
function setBadge(n,dm=0){
  document.querySelectorAll(".badge").forEach(b=>{const v=b.classList.contains("dm-badge")?dm:b.classList.contains("act-badge")?n:n+dm;b.hidden=!v;b.textContent=v>99?"99+":String(v);});
}
async function refreshBadge(){
  if(!currentUser||!db){setBadge(0);return;}
  const [a,b]=await Promise.all([
    db.from("notifications").select("*",{count:"exact",head:true}).eq("user_id",currentUser.id).is("read_at",null),
    db.from("messages").select("*",{count:"exact",head:true}).eq("recipient_id",currentUser.id).is("read_at",null)
  ]);
  setBadge(a.count||0,b.count||0);
}
function watchInbox(){
  if(inboxChannel&&db){db.removeChannel(inboxChannel);inboxChannel=null;}
  setBadge(0);
  if(!currentUser||!db)return;
  refreshBadge();
  inboxChannel=db.channel(`inbox:${currentUser.id}`)
    .on("postgres_changes",{event:"INSERT",schema:"public",table:"notifications",filter:`user_id=eq.${currentUser.id}`},async payload=>{
      const n=payload.new;
      if(!profiles[n.actor_id]){
        const {data:p}=await db.from("profiles").select("*").eq("id",n.actor_id).maybeSingle();
        if(p)profiles[p.id]=p;
      }
      if(document.body.dataset.page==="inbox")renderInbox();
      else{refreshBadge();toast(`${nameOf(n.actor_id)} ${notifText(n,true)}`);}
    })
    .on("postgres_changes",{event:"INSERT",schema:"public",table:"messages",filter:`recipient_id=eq.${currentUser.id}`},async ({new:m})=>{
      if(blocked.has(m.sender_id))return;
      if(document.body.dataset.page==="dm"&&dmWith===m.sender_id){
        showTyping(false);addMsg(m);
        db.from("messages").update({read_at:new Date().toISOString()}).eq("id",m.id).then(()=>{},()=>{});
        return;
      }
      await needProfiles([m.sender_id]);
      refreshBadge();
      if(document.body.dataset.page==="dms")renderMessages();
      else toast(`${nameOf(m.sender_id)} sent you a DM`);
    })
    .on("postgres_changes",{event:"UPDATE",schema:"public",table:"messages",filter:`recipient_id=eq.${currentUser.id}`},({new:m})=>{
      if(document.body.dataset.page==="dm"&&dmWith===m.sender_id)updateMsg(m);
    })
    .on("postgres_changes",{event:"UPDATE",schema:"public",table:"messages",filter:`sender_id=eq.${currentUser.id}`},({new:m})=>{
      // read_at landing on a message you sent: show "Seen"
      if(document.body.dataset.page==="dm"&&dmWith===m.recipient_id&&chatMsgs.has(m.id))updateMsg(m);
    }).subscribe();
}
function notifText(n,plain){
  if(n.type==="like")return "liked your video";
  if(n.type==="follow")return "started following you";
  if(n.type==="reply")return plain?"replied to your comment":`replied: ${captionHTML(n.body||"")}`;
  if(n.type==="heart")return plain?"hearted your comment":`hearted your comment: ${captionHTML(n.body||"")}`;
  if(n.type==="post")return plain?"posted a new video":`posted a new video: ${captionHTML(n.body||"")}`;
  if(n.type==="mention")return plain?"mentioned you":`mentioned you: ${captionHTML(n.body||"")}`;
  return plain?"commented on your video":`commented: ${captionHTML(n.body||"")}`;
}
// ---------- Activity ----------
let actFilter="all",actRows=[],actVideos={},actUnread=new Set();
const ACT_TYPES={all:null,likes:["like","heart"],comments:["comment","reply"],mentions:["mention"],follows:["follow"]};
const ACT_VERB={like:"liked your video",comment:"commented",reply:"replied to your comment",heart:"hearted your comment",
  follow:"started following you",post:"posted a new video",mention:"mentioned you"};
const ACT_BADGE={like:"like-on",comment:"comment",reply:"comment",heart:"heart-small",follow:"user",post:"play",mention:"@"};
function actSection(iso,isNew){
  if(isNew)return "New";
  const d=new Date(iso),now=new Date();
  if(d.toDateString()===now.toDateString())return "Today";
  return now-d<7*864e5?"This week":"Earlier";
}
function actRowHTML(g){
  const n=g.items[0],actors=g.actors,v=n.video_id&&actVideos[n.video_id];
  const names=actors.length===1?`<b>${escapeHTML(shownName(actors[0]))}</b>`
    :actors.length===2?`<b>${escapeHTML(shownName(actors[0]))}</b> and <b>${escapeHTML(shownName(actors[1]))}</b>`
    :`<b>${escapeHTML(shownName(actors[0]))}</b> and ${actors.length-1} others`;
  const badge=ACT_BADGE[n.type]||"bell";
  const quote=n.body&&n.type!=="like"&&n.type!=="follow"?`<span class="act-quote">${captionHTML(n.body)}</span>`:"";
  const right=v?`<img class="act-thumb" src="${escapeHTML(posterURL(v))}" alt="" loading="lazy">`
    :n.type==="follow"&&!following.has(n.actor_id)?`<button class="btn btn-sun act-follow" type="button" data-action="follow" data-uid="${escapeHTML(n.actor_id)}">Follow back</button>`:"";
  return `<div class="act-row${g.isNew?" new":""}" role="button" tabindex="0" data-open="${v?"v:"+escapeHTML(v.id):"u:"+escapeHTML(n.actor_id)}">
    <span class="act-av${actors.length>1?" stack":""}">${actors.slice(0,2).map(u=>avatarHTML(profiles[u],"xl")).join("")}
      <i class="act-type t-${escapeHTML(n.type)}" aria-hidden="true">${badge==="@"?"@":icon(badge)}</i></span>
    <span class="act-text">${names} ${ACT_VERB[n.type]||""}<time>${timeAgo(n.created_at)}</time>${quote}</span>
    ${right}</div>`;
}
function drawInbox(){
  const list=$("inboxList"),types=ACT_TYPES[actFilter];
  document.querySelectorAll("[data-filter]").forEach(b=>b.setAttribute("aria-selected",String(b.dataset.filter===actFilter)));
  const rows=actRows.filter(n=>!types||types.includes(n.type));
  if(!rows.length){
    list.innerHTML=actFilter==="all"?emptyNote("bell","Nothing here yet","Likes, comments, mentions and new followers show up here.")
      :emptyNote("bell","Nothing here yet","Try another filter, or check back later.");
    return;
  }
  // Group into sections; likes on the same video in a section collapse into one row.
  const sections=new Map();
  for(const n of rows){
    const isNew=actUnread.has(n.id),sec=actSection(n.created_at,isNew);
    if(!sections.has(sec))sections.set(sec,[]);
    const groups=sections.get(sec);
    const same=n.type==="like"&&groups.find(g=>g.items[0].type==="like"&&g.items[0].video_id===n.video_id);
    if(same){same.items.push(n);if(!same.actors.includes(n.actor_id))same.actors.push(n.actor_id);same.isNew=same.isNew||isNew;}
    else groups.push({items:[n],actors:[n.actor_id],isNew});
  }
  list.innerHTML=[...sections].map(([sec,groups])=>`<section class="act-group" aria-label="${sec}"><h2>${sec}</h2>${groups.map(actRowHTML).join("")}</section>`).join("");
}
async function renderInbox(){
  if(!currentUser||!db)return;
  const list=$("inboxList");
  if(!list.children.length)list.innerHTML=gridNote("Loading…");
  const {data,error}=await db.from("notifications").select("*").eq("user_id",currentUser.id).order("created_at",{ascending:false}).limit(80);
  if(error){list.innerHTML=emptyNote("search-x","Couldn't load your activity","Check your connection and try again.");return;}
  const rows=(data||[]).filter(n=>!blocked.has(n.actor_id));
  rows.filter(n=>!n.read_at).forEach(n=>actUnread.add(n.id));
  const vids=[...new Set(rows.map(n=>n.video_id).filter(id=>id&&!actVideos[id]))];
  const [,vres]=await Promise.all([
    needProfiles(rows.map(n=>n.actor_id)),
    vids.length?db.from("videos").select("id,storage_path").in("id",vids):{data:[]}
  ]);
  (vres.data||[]).forEach(v=>{actVideos[v.id]=v;});
  actRows=rows;drawInbox();
  db.from("notifications").update({read_at:new Date().toISOString()}).eq("user_id",currentUser.id).is("read_at",null).then(refreshBadge,()=>{});
}
document.querySelector(".act-chips").addEventListener("click",e=>{
  const b=e.target.closest("[data-filter]");if(!b)return;
  actFilter=b.dataset.filter;drawInbox();
});
// ---------- DMs ----------
// People can message each other only while they follow each other; the database enforces this too.
let dmWith=null,lastMsgAt=0;
async function needProfiles(ids){
  const missing=[...new Set(ids)].filter(u=>u&&!profiles[u]);
  if(!missing.length)return;
  const {data}=await db.from("profiles").select("*").in("id",missing);
  (data||[]).forEach(p=>{profiles[p.id]=p;});
}
async function renderMessages(){
  if(!currentUser||!db)return;
  const list=$("dmList"),me=currentUser.id;
  if(!list.children.length)list.innerHTML=gridNote("Loading…");
  const [res,fol]=await Promise.all([
    db.from("messages").select("*").or(`sender_id.eq.${me},recipient_id.eq.${me}`).order("created_at",{ascending:false}).limit(300),
    db.from("follows").select("follower_id").eq("following_id",me)
  ]);
  if(res.error){list.innerHTML=emptyNote("search-x","Couldn't load your DMs","Check your connection and try again.");return;}
  const latest=new Map(),unread={};
  for(const m of res.data||[]){
    const o=m.sender_id===me?m.recipient_id:m.sender_id;
    if(blocked.has(o))continue;
    if(!latest.has(o))latest.set(o,m);
    if(m.recipient_id===me&&!m.read_at)unread[o]=(unread[o]||0)+1;
  }
  const followsMe=new Set((fol.data||[]).map(r=>r.follower_id));
  const fresh=[...following].filter(u=>followsMe.has(u)&&!blocked.has(u)&&!latest.has(u));
  await needProfiles([...latest.keys(),...fresh]);
  const nameAttr=u=>escapeHTML((nameOf(u)+" "+(profiles[u]?.display_name||"")).toLowerCase());
  let html="";
  if(fresh.length)html+=`<h2 class="dm-label">Start a chat</h2><div class="dm-strip">${fresh.map(u=>`<a class="dm-person" href="#/dm/${encodeURIComponent(u)}" data-name="${nameAttr(u)}">${avatarHTML(profiles[u],"lg")}<span>${escapeHTML(nameOf(u))}</span></a>`).join("")}</div>`;
  if(latest.size)html+=`<h2 class="dm-label">Chats</h2><div class="dm-list">${[...latest].map(([o,m])=>{
    const n=unread[o]||0;
    return `<a class="dm-row${n?" unread":""}" href="#/dm/${encodeURIComponent(o)}" data-name="${nameAttr(o)}">
      ${avatarHTML(profiles[o],"lg")}
      <span class="dm-main"><b>${escapeHTML(shownName(o))}</b><span class="dm-prev">${m.sender_id===me?"You: ":""}${escapeHTML(m.body)}</span></span>
      <span class="dm-side"><time>${timeAgo(m.created_at)}</time>${n?`<i class="dm-count">${n>9?"9+":n}</i>`:""}</span></a>`;}).join("")}</div>`;
  list.innerHTML=html||emptyNote("send","No DMs yet","Once you and someone follow each other, you can DM them here.");
  filterDms();
}
function filterDms(){
  const q=$("dmSearch").value.trim().replace(/^@/,"").toLowerCase();
  $("dmList").querySelectorAll("[data-name]").forEach(el=>{el.hidden=!!q&&!el.dataset.name.includes(q);});
}
$("dmSearch").addEventListener("input",filterDms);
const msgTime=iso=>new Date(iso).toLocaleString([],{weekday:"short",hour:"numeric",minute:"2-digit"});
function addMsg(m){
  const log=$("chatLog");
  log.querySelector(".search-empty")?.remove();
  if(log.querySelector(`[data-mid="${CSS.escape(m.id)}"]`))return;
  const t=new Date(m.created_at).getTime();
  if(t-lastMsgAt>15*60e3)log.insertAdjacentHTML("beforeend",`<div class="msg-time">${escapeHTML(msgTime(m.created_at))}</div>`);
  lastMsgAt=t;
  const me=m.sender_id===currentUser.id;
  chatMsgs.set(m.id,m);
  const attrs=m.video_id?` data-video="${escapeHTML(m.video_id)}" role="button" tabindex="0" aria-label="Open shared video"`
    :me?` role="button" tabindex="0" title="Edit message"`:"";
  const el=toEl(`<div class="msg${me?" me":""}${m.video_id?" msg-video":""}${m.gif_url?" msg-gif":""}" data-mid="${escapeHTML(m.id)}"${m.gif_url?"":attrs}>${msgInner(m)}</div>`);
  const typing=log.querySelector(".typing");
  if(typing)log.insertBefore(el,typing);else log.appendChild(el);
  hydrateLinkCards(el);
  if(m.video_id&&!(m.video_id in dmVideos))loadDmVideos([m.video_id]).then(()=>updateMsg(m));
  renderSeen();
  log.scrollTop=log.scrollHeight;
}
// Videos shared in DMs, by id (null when removed).
const dmVideos={};
async function loadDmVideos(ids){
  ids=[...new Set(ids)].filter(id=>!(id in dmVideos));
  if(!ids.length)return;
  const {data}=await liveVideos(()=>db.from("videos").select("*").in("id",ids));
  ids.forEach(id=>{dmVideos[id]=(data||[]).find(v=>v.id===id)||null;});
  await needProfiles((data||[]).map(v=>v.user_id));
}
// "Seen" sits under your last message once the other person has opened the chat.
function renderSeen(){
  const log=$("chatLog");
  log.querySelector(".msg-seen")?.remove();
  const last=[...log.querySelectorAll(".msg:not(.typing)")].pop();
  if(!last?.classList.contains("me")||!chatMsgs.get(last.dataset.mid)?.read_at)return;
  last.insertAdjacentHTML("afterend",`<div class="msg-seen">Seen</div>`);
}
const chatMsgs=new Map();
let editingMsg=null;
function msgInner(m){
  if(m.gif_url)return `<img src="${escapeHTML(m.gif_url)}" alt="GIF" loading="lazy">`;
  if(m.video_id){
    const v=dmVideos[m.video_id];
    if(v===undefined)return `<div class="mv-text"><span>Loading video…</span></div>`;
    if(!v)return `<div class="mv-text"><span>This video isn't available anymore.</span></div>`;
    return `<img src="${escapeHTML(posterURL(v))}" alt="" loading="lazy"><div class="mv-text"><b>${escapeHTML(nameOf(v.user_id))}</b><span>${escapeHTML(v.title||"")}</span></div>`;
  }
  return captionHTML(m.body)+(m.edited_at?`<span class="msg-edited">Edited</span>`:"")+linkCardHTML(m.body);
}
function updateMsg(m){
  chatMsgs.set(m.id,m);
  const el=$("chatLog").querySelector(`[data-mid="${CSS.escape(m.id)}"]`);
  if(el){el.innerHTML=msgInner(m);hydrateLinkCards(el);}
  renderSeen();
}
function startEditing(id){
  const m=chatMsgs.get(id);if(!m||m.video_id||m.gif_url||$("chatForm").hidden)return;
  stopEditing();sendTyping(false);
  editingMsg=id;
  $("chatLog").querySelector(`[data-mid="${CSS.escape(id)}"]`)?.classList.add("editing");
  $("chatEditing").hidden=false;
  const i=$("chatInput");i.value=m.body;i.focus();i.setSelectionRange(i.value.length,i.value.length);
  $("chatSend").disabled=false;
}
function stopEditing(){
  if(!editingMsg)return;
  $("chatLog").querySelector(".msg.editing")?.classList.remove("editing");
  editingMsg=null;$("chatEditing").hidden=true;
  $("chatInput").value="";$("chatSend").disabled=true;
}
function chatTap(target){
  const card=target.closest("[data-video]");
  if(card){if(dmVideos[card.dataset.video])jumpToVideo(card.dataset.video);return true;}
  const b=target.closest(".msg.me");
  if(b){startEditing(b.dataset.mid);return true;}
  const r=target.closest("[data-report-m]");
  if(r){openReport("message",r.dataset.reportM,chatMsgs.get(r.dataset.reportM)?.body||"");r.remove();return true;}
  const theirs=target.closest(".msg:not(.me)");
  if(theirs&&!target.closest("a,img")){
    const open=theirs.nextElementSibling?.matches(".msg-report");
    $("chatLog").querySelectorAll(".msg-report").forEach(x=>x.remove());
    if(!open)theirs.insertAdjacentHTML("afterend",`<button class="msg-report" type="button" data-report-m="${escapeHTML(theirs.dataset.mid)}">${icon("flag")}Report</button>`);
    return true;
  }
  return false;
}
$("chatLog").addEventListener("click",e=>chatTap(e.target));
$("chatLog").addEventListener("keydown",e=>{if((e.key==="Enter"||e.key===" ")&&e.target.closest(".msg[role=button]")){e.preventDefault();chatTap(e.target);}});

// Typing bubbles go over a broadcast channel shared by the two people; nothing is stored.
let typingChannel=null,typingTimer=0,lastTypingSent=0;
function joinTyping(uid){
  leaveTyping();
  typingChannel=db.channel(`typing:${[currentUser.id,uid].sort().join(":")}`,{config:{broadcast:{self:false}}})
    .on("broadcast",{event:"typing"},({payload})=>{if(payload?.from===dmWith)showTyping(!!payload.on);})
    .subscribe();
}
function leaveTyping(){
  clearTimeout(typingTimer);
  if(typingChannel&&db){sendTyping(false);db.removeChannel(typingChannel);}
  typingChannel=null;lastTypingSent=0;
  $("chatLog").querySelector(".typing")?.remove();
}
function sendTyping(on){
  if(!typingChannel||!currentUser)return;
  const now=Date.now();
  if(on&&now-lastTypingSent<2000)return; // at most one "typing" ping every 2s
  if(!on&&!lastTypingSent)return;
  lastTypingSent=on?now:0;
  typingChannel.send({type:"broadcast",event:"typing",payload:{from:currentUser.id,on}});
}
function showTyping(on){
  clearTimeout(typingTimer);
  const log=$("chatLog");let b=log.querySelector(".typing");
  if(!on){b?.remove();return;}
  if(!b){log.querySelector(".search-empty")?.remove();log.insertAdjacentHTML("beforeend",`<div class="msg typing" role="status" aria-label="${escapeHTML(nameOf(dmWith))} is typing"><i></i><i></i><i></i></div>`);}
  const nearBottom=log.scrollHeight-log.scrollTop-log.clientHeight<120;
  if(nearBottom)log.scrollTop=log.scrollHeight;
  typingTimer=setTimeout(()=>showTyping(false),5000); // their tab may close without saying so
}
async function renderChat(uid){
  if(!currentUser||!db)return;
  if(uid===currentUser.id){go("#/dms");return;}
  dmWith=uid;lastMsgAt=0;
  stopEditing();chatMsgs.clear();leaveTyping();
  if(gifTarget==="dm")closeGifPicker();
  const log=$("chatLog"),me=currentUser.id;
  log.innerHTML=gridNote("Loading…");
  $("chatInput").value="";$("chatSend").disabled=true;
  $("chatForm").hidden=true;$("chatLocked").hidden=true;
  const [res,fm]=await Promise.all([
    db.from("messages").select("*").or(`and(sender_id.eq.${me},recipient_id.eq.${uid}),and(sender_id.eq.${uid},recipient_id.eq.${me})`).order("created_at",{ascending:true}).limit(500),
    db.from("follows").select("*",{count:"exact",head:true}).eq("follower_id",uid).eq("following_id",me),
    needProfiles([uid])
  ]);
  if(dmWith!==uid)return;
  $("chatWho").innerHTML=avatarHTML(profiles[uid],"md")+`<b>${escapeHTML(shownName(uid))}</b>`;
  $("chatWho").onclick=()=>openUserProfile(uid);
  log.innerHTML="";
  await loadDmVideos((res.data||[]).filter(m=>m.video_id).map(m=>m.video_id));
  if(dmWith!==uid)return;
  (res.data||[]).forEach(addMsg);
  if(!res.data?.length)log.innerHTML=`<div class="search-empty"><strong>Say hi to ${escapeHTML(nameOf(uid))}</strong>Only the two of you can see these messages.</div>`;
  const canSend=following.has(uid)&&!!fm.count&&!blocked.has(uid);
  if(canSend)joinTyping(uid);
  $("chatForm").hidden=!canSend;
  const locked=$("chatLocked");locked.hidden=canSend;
  if(!canSend)locked.innerHTML=blocked.has(uid)?"You blocked this account."
    :`You can DM ${escapeHTML(nameOf(uid))} when you follow each other.`+(following.has(uid)?"":`<button class="btn btn-sun" onclick="toggleFollow('${escapeHTML(uid)}').then(()=>renderChat('${escapeHTML(uid)}'))">Follow</button>`);
  else if(matchMedia("(hover:hover)").matches)$("chatInput").focus();
  log.scrollTop=log.scrollHeight;
  db.from("messages").update({read_at:new Date().toISOString()}).eq("sender_id",uid).eq("recipient_id",me).is("read_at",null).then(refreshBadge,()=>{});
}
async function sendDmGif(url){
  const to=dmWith;if(!to||!currentUser||!db)return;
  const {data,error}=await db.from("messages").insert({sender_id:currentUser.id,recipient_id:to,body:"Sent a GIF",gif_url:url}).select().single();
  if(error){toast(/slow down/i.test(error.message||"")?"Slow down a little":/row-level security/i.test(error.message||"")?"You can only DM people who follow you back":"Couldn't send");return;}
  if(dmWith===to)addMsg(data);
}
$("chatForm").addEventListener("submit",async e=>{
  e.preventDefault();
  const body=$("chatInput").value.trim(),to=dmWith;
  if(!body||!to||!db||!currentUser)return;
  $("chatSend").disabled=true;
  if(editingMsg){
    const id=editingMsg,old=chatMsgs.get(id);
    if(old&&old.body===body){stopEditing();return;}
    const {data,error}=await db.rpc("edit_message",{mid:id,new_body:body});
    if(error){$("chatSend").disabled=false;toast("Couldn't edit message");return;}
    updateMsg(data);stopEditing();
    return;
  }
  sendTyping(false);
  const {data,error}=await db.from("messages").insert({sender_id:currentUser.id,recipient_id:to,body}).select().single();
  if(error){
    $("chatSend").disabled=false;
    toast(/slow down/i.test(error.message||"")?"Slow down a little":/row-level security/i.test(error.message||"")?"You can only DM people who follow you back":"Couldn't send");
    return;
  }
  if(dmWith===to){$("chatInput").value="";addMsg(data);}
});

// ---------- Share sheet ----------
let shareId=null;
function shareURL(id){return location.origin+location.pathname+"?short="+encodeURIComponent(id);}
// People you can DM (you follow each other), people you've messaged most recently first.
async function loadMutuals(){
  if(!currentUser||!db)return [];
  const me=currentUser.id;
  const [{data},{data:recent}]=await Promise.all([
    db.from("follows").select("follower_id").eq("following_id",me),
    db.from("messages").select("sender_id,recipient_id").or(`sender_id.eq.${me},recipient_id.eq.${me}`).order("created_at",{ascending:false}).limit(200),
  ]);
  const followsMe=new Set((data||[]).map(r=>r.follower_id));
  const rank=new Map();
  (recent||[]).forEach(m=>{const o=m.sender_id===me?m.recipient_id:m.sender_id;if(!rank.has(o))rank.set(o,rank.size);});
  return [...following].filter(u=>followsMe.has(u)&&!blocked.has(u))
    .sort((a,b)=>(rank.get(a)??1e9)-(rank.get(b)??1e9)||nameOf(a).localeCompare(nameOf(b)));
}
async function openShare(id){
  shareId=id;
  $("shareMore").hidden=!navigator.share;
  const box=$("sharePeople");
  box.innerHTML=currentUser?`<p class="share-note">Loading…</p>`:`<p class="share-note">Sign in to send videos to friends in your DMs.</p>`;
  openModal("shareModal");
  if(!currentUser)return;
  $("shareSearch").value="";$("shareMsg").value="";
  $("shareSearchBox").hidden=$("shareMsg").hidden=true;
  const people=await loadMutuals();
  await needProfiles(people);
  if(shareId!==id)return;
  box.innerHTML=people.length
    ?`<div class="share-people">${people.map(u=>`<button class="share-person" data-send="${escapeHTML(u)}" data-name="${escapeHTML((nameOf(u)+" "+(profiles[u]?.display_name||"")).toLowerCase())}" type="button">${avatarHTML(profiles[u],"lg")}<span>${escapeHTML(shownName(u))}</span></button>`).join("")}</div>`
    :`<p class="share-note">Once you and someone follow each other, you can send them videos here.</p>`;
  $("shareSearchBox").hidden=people.length<7;
  $("shareMsg").hidden=!people.length;
}
$("shareSearch").addEventListener("input",e=>{
  const q=e.target.value.trim().toLowerCase().replace(/^@/,"");
  $("sharePeople").querySelectorAll(".share-person").forEach(b=>{b.hidden=!!q&&!b.dataset.name.includes(q);});
});
$("sharePeople").addEventListener("click",async e=>{
  const b=e.target.closest("[data-send]");
  if(!b||b.disabled||!shareId||!currentUser)return;
  b.disabled=true;
  const to=b.dataset.send;
  const {error}=await db.from("messages").insert({sender_id:currentUser.id,recipient_id:to,body:"Shared a video",video_id:shareId});
  if(error){b.disabled=false;toast(/slow down/i.test(error.message||"")?"Slow down a little":"Couldn't send");return;}
  // The optional message goes right after the video, as its own message.
  const note=$("shareMsg").value.trim();
  if(note)await db.from("messages").insert({sender_id:currentUser.id,recipient_id:to,body:note.slice(0,1000)});
  b.classList.add("sent");
  b.insertAdjacentHTML("beforeend",`<i class="sent-mark">${icon("check")}</i>`);
  toast(`Sent to ${nameOf(to)}`);
});
$("shareCopy").addEventListener("click",()=>{
  const url=shareURL(shareId);
  if(navigator.clipboard)navigator.clipboard.writeText(url).then(()=>toast("Link copied"),()=>toast("Couldn't copy"));
  else{
    const tmp=document.createElement("textarea");tmp.value=url;document.body.appendChild(tmp);tmp.select();
    try{document.execCommand("copy");toast("Link copied")}catch{}
    tmp.remove();
  }
});
$("shareMore").addEventListener("click",()=>{
  const v=allVideos.find(x=>String(x.id)===String(shareId));
  navigator.share?.({title:v?.title||"4leaf",url:shareURL(shareId)}).catch(()=>{});
});

// ---------- Sounds ----------
// A sound is identified by the video it came from; other videos point at it with sound_id.
let soundPageId=null,soundPanelId=null,soundAudio=null;
function stopSoundPreview(){
  if(soundAudio){soundAudio.pause();soundAudio=null;}
  document.querySelectorAll(".sound-play").forEach(b=>{b.innerHTML=icon("play");b.setAttribute("aria-label","Play sound");});
}
// where: "page" (#/sound/<id>) or "panel" (the side panel opened from a video)
async function renderSound(id,where="page"){
  const panel=where==="panel",head=$(panel?"soundPanelHead":"soundHead"),grid=$(panel?"soundPanelGrid":"soundGrid");
  const current=()=>(panel?soundPanelId:soundPageId)===id;
  if(panel)soundPanelId=id;else soundPageId=id;
  stopSoundPreview();
  head.innerHTML="";grid.innerHTML=gridNote("Loading…");
  const [srcRes,usesRes]=await Promise.all([
    liveVideos(()=>db.from("videos").select("*").eq("id",id)),
    liveVideos(()=>db.from("videos").select("*").eq("sound_id",id).order("created_at",{ascending:false}).limit(60))
  ]);
  const src=srcRes.data?.[0];
  if(!current())return;
  if(!src){grid.innerHTML=emptyNote("music","This sound isn't available","The video it came from was removed.");return;}
  soundSources[id]=src;
  const vids=[src,...(usesRes.data||[])].filter(v=>!blocked.has(v.user_id));
  await loadExtrasFor(vids);
  if(!current())return;
  const uid=escapeHTML(src.user_id),n=vids.length;
  head.innerHTML=`<div class="sound-cover"><img src="${escapeHTML(posterURL(src))}" alt=""><button class="sound-play" type="button" data-sid="${escapeHTML(id)}" aria-label="Play sound">${icon("play")}</button></div>
    <div class="sound-meta"><${panel?"h2":"h1"} class="doc-title">original sound</${panel?"h2":"h1"}><button class="by c-user" data-user="${uid}" type="button">${escapeHTML(nameOf(src.user_id))}</button>
    <small>${fmt(n)} video${n===1?"":"s"}</small>
    <button class="btn btn-sun" type="button" onclick="closeModal('soundModal');useSound('${escapeHTML(id)}')">${icon("music")}Use this sound</button></div>`;
  grid.innerHTML=vids.map(tileHTML).join("");
}
function openSoundPanel(id){
  if(!id||!db)return;
  openModal("soundModal");
  renderSound(id,"panel");
}
function soundHeadClick(e){
  const u=e.target.closest("[data-user]");
  if(u){closeModal("soundModal");openUserProfile(u.dataset.user);return;}
  const b=e.target.closest(".sound-play");
  if(!b)return;
  if(soundAudio){stopSoundPreview();return;}
  const src=soundSources[b.dataset.sid];if(!src)return;
  // Cloudinary hands back just the audio track when asked for .mp3
  soundAudio=new Audio(`${CLD}/${src.storage_path.replace(/\.[^.]+$/,".mp3")}`);
  soundAudio.onended=stopSoundPreview;
  if(activeVideo)activeVideo.pause();
  soundAudio.play().then(()=>{b.innerHTML=icon("pause");b.setAttribute("aria-label","Pause sound");},()=>{toast("Couldn't play this sound");soundAudio=null;});
}
$("soundHead").addEventListener("click",soundHeadClick);
$("soundPanelHead").addEventListener("click",soundHeadClick);
// On phones the panel covers the video, so close it when a video is picked.
$("soundPanelGrid").addEventListener("click",e=>{if(e.target.closest(".video-tile")&&innerWidth<721)closeModal("soundModal");},true);

// ---------- Moderation ----------
let isAdmin=false,adminTab="reports",adminSearchTimer=0;
async function loadAdmin(){
  isAdmin=false;
  if(currentUser&&db){try{const {data}=await db.rpc("is_admin");isAdmin=data===true;}catch{}}
  document.querySelectorAll(".nav-admin,#adminLink,.nav-admin-only").forEach(el=>{el.hidden=!isAdmin;});
}
function setAdminTab(tab){
  adminTab=tab;
  document.querySelectorAll("[data-atab]").forEach(b=>b.setAttribute("aria-selected",String(b.dataset.atab===tab)));
  renderAdmin();
}
const isBanned=uid=>!!profiles[uid]?.banned_at;
function adminVideoRow(v,extra=""){
  const uid=escapeHTML(v.user_id),name=escapeHTML(nameOf(v.user_id)),mine=v.user_id===currentUser.id;
  return `<div class="adm-row" data-vid="${escapeHTML(v.id)}" data-uid="${uid}">
    <img class="adm-thumb" src="${escapeHTML(posterURL(v))}" alt="Watch video" data-watch="${escapeHTML(v.id)}">
    <div class="adm-main">
      <div class="cap">${escapeHTML(v.title||"Untitled")}${v.hidden_at?`<span class="adm-tag">Hidden</span>`:""}${isBanned(v.user_id)?`<span class="adm-tag">Banned</span>`:""}</div>
      ${extra}
      <div class="adm-actions">
        <button class="btn ${v.hidden_at?"btn-ghost":"btn-danger"}" data-adm="${v.hidden_at?"restore":"hide"}">${v.hidden_at?"Restore video":"Hide video"}</button>
        ${v._reports?`<button class="btn btn-ghost" data-adm="dismiss">Dismiss reports</button>`:""}
        ${mine?"":`<button class="btn btn-ghost" data-adm="${isBanned(v.user_id)?"unban":"ban"}">${isBanned(v.user_id)?"Unban":"Ban"} ${name}</button>`}
      </div>
    </div></div>`;
}
const adminVideos={};
async function renderAdmin(){
  if(!isAdmin){go("#/");return;}
  const body=$("adminBody"),tab=adminTab;
  body.innerHTML=gridNote("Loading…");
  if(tab==="users"){
    body.innerHTML=`<label class="searchbar" id="admUserQ">${icon("search")}<input type="search" placeholder="Search usernames" aria-label="Search usernames" autocomplete="off"></label><div id="admUsers"></div>`;
    body.querySelector("input").addEventListener("input",e=>{clearTimeout(adminSearchTimer);adminSearchTimer=setTimeout(()=>renderAdminUsers(e.target.value),250);});
    renderAdminUsers("");
    return;
  }
  let videos=[],groups=new Map(),others=[];
  if(tab==="reports"){
    const {data,error}=await db.from("reports").select("*").order("created_at",{ascending:false}).limit(300);
    if(error){body.innerHTML=emptyNote("search-x","Couldn't load reports",escapeHTML(error.message));return;}
    // Group reports about the same thing. Comments/messages that were since deleted keep their copied text.
    const byTarget=new Map();
    for(const r of data||[]){
      const key=r.video_id?"v:"+r.video_id:r.comment_id?"c:"+r.comment_id:r.message_id?"m:"+r.message_id:r.profile_id?"p:"+r.profile_id:"gone:"+r.id;
      const g=byTarget.get(key)||{key,kind:r.kind,n:0,last:r.created_at,reasons:{},ids:[],r};
      g.n++;g.reasons[r.reason]=(g.reasons[r.reason]||0)+1;g.ids.push(r.id);byTarget.set(key,g);
    }
    for(const g of byTarget.values()){if(g.r.video_id)groups.set(g.r.video_id,g);else others.push(g);}
    if(groups.size){const res=await db.from("videos").select("*").in("id",[...groups.keys()]);videos=res.data||[];}
    await needProfiles(others.map(g=>g.r.reported_user_id));
  }else{
    const res=await db.from("videos").select("*").not("hidden_at","is",null).order("hidden_at",{ascending:false}).limit(100);
    videos=res.data||[];
  }
  await needProfiles(videos.map(v=>v.user_id));
  if(adminTab!==tab)return;
  videos.forEach(v=>{adminVideos[v.id]=v;});
  if(tab==="reports"){
    const reasons=g=>`<div class="adm-reasons">${Object.entries(g.reasons).map(([r,n])=>`<span>${escapeHTML(r)}${n>1?` ×${n}`:""}</span>`).join("")}</div>`;
    const rows=[
      ...videos.map(v=>{const g=groups.get(v.id);v._reports=g.n;return {n:g.n,html:adminVideoRow(v,`<small>Posted by <button class="c-user" data-user="${escapeHTML(v.user_id)}">${escapeHTML(nameOf(v.user_id))}</button>. Reported ${g.n} time${g.n===1?"":"s"}, latest ${timeAgo(g.last)}.</small>${reasons(g)}`)};}),
      ...others.map(g=>({n:g.n,html:adminReportRow(g,reasons(g))})),
    ].sort((a,b)=>b.n-a.n);
    body.innerHTML=rows.map(r=>r.html).join("")||emptyNote("flag","No open reports","Reported videos, comments, messages and accounts show up here.");
  }else{
    body.innerHTML=videos.map(v=>adminVideoRow(v,`<small>Posted by <button class="c-user" data-user="${escapeHTML(v.user_id)}">${escapeHTML(nameOf(v.user_id))}</button>. Hidden ${timeAgo(v.hidden_at)}.</small>`)).join("")
      ||emptyNote("film","No hidden videos","Videos you hide from reports show up here, so you can restore them.");
  }
}
// A reported comment, message or account: the copied text, who it's about, and what you can do.
function adminReportRow(g,reasonsHTML){
  const r=g.r,uid=r.reported_user_id,u=escapeHTML(uid||""),mine=uid===currentUser.id;
  const what={comment:"Comment",message:"Direct message",profile:"Account"}[g.kind]||g.kind;
  const gone=(g.kind==="comment"&&!r.comment_id)||(g.kind==="message"&&!r.message_id);
  return `<div class="adm-row" data-uid="${u}" data-rids="${g.ids.join(",")}"${r.comment_id?` data-cid="${escapeHTML(r.comment_id)}"`:""}>
    <div class="adm-main">
      <span class="adm-kind">${what}${gone?" (deleted)":""}</span>
      <p class="adm-excerpt">${escapeHTML(r.excerpt||"")}</p>
      <small>By <button class="c-user" data-user="${u}">${escapeHTML(nameOf(uid))}</button>. Reported ${g.n} time${g.n===1?"":"s"}, latest ${timeAgo(g.last)}.${g.kind==="message"?" Only the person who received it reported it.":""}</small>
      ${reasonsHTML}
      <div class="adm-actions">
        ${r.comment_id?`<button class="btn btn-danger" data-adm="delcomment">Delete comment</button>`:""}
        <button class="btn btn-ghost" data-adm="dismiss">Dismiss</button>
        ${mine||!uid?"":`<button class="btn btn-ghost" data-adm="${isBanned(uid)?"unban":"ban"}">${isBanned(uid)?"Unban":"Ban"} ${escapeHTML(nameOf(uid))}</button>`}
      </div>
    </div></div>`;
}
async function renderAdminUsers(q){
  const box=$("admUsers");if(!box)return;
  q=q.trim().replace(/^@/,"").toLowerCase().replace(/[^a-z0-9_]/g,"");
  let query=db.from("profiles").select("*").order("username").limit(30);
  query=q?query.ilike("username",`%${q}%`):query.not("banned_at","is",null);
  const {data,error}=await query;
  if(!$("admUsers"))return;
  if(error){box.innerHTML=emptyNote("search-x","Couldn't load accounts",escapeHTML(error.message));return;}
  (data||[]).forEach(p=>{profiles[p.id]=p;});
  box.innerHTML=(data||[]).map(p=>{
    const uid=escapeHTML(p.id),mine=p.id===currentUser.id;
    return `<div class="adm-row adm-user" data-uid="${uid}"><div class="adm-main">${avatarHTML(p,"md")}
      <button class="c-user" data-user="${uid}">${escapeHTML(nameOf(p.id))}</button>${p.banned_at?`<span class="adm-tag">Banned</span>`:""}
      ${mine?"":`<div class="adm-actions"><button class="btn ${p.banned_at?"btn-ghost":"btn-danger"}" data-adm="${p.banned_at?"unban":"ban"}">${p.banned_at?"Unban":"Ban"}</button></div>`}</div></div>`;
  }).join("")||(q?emptyNote("search-x","No accounts match",`Nobody's username contains "${escapeHTML(q)}".`):emptyNote("users","No banned accounts","Search for a username to ban someone."));
}
$("adminBody").addEventListener("click",async e=>{
  const u=e.target.closest("[data-user]");
  if(u){openUserProfile(u.dataset.user);return;}
  const w=e.target.closest("[data-watch]");
  if(w){const v=adminVideos[w.dataset.watch];if(v)window.open(videoURL(v),"_blank","noopener");return;}
  const b=e.target.closest("[data-adm]");
  if(!b)return;
  const row=b.closest(".adm-row"),vid=row.dataset.vid,uid=row.dataset.uid,act=b.dataset.adm,rids=row.dataset.rids?.split(",");
  if(act==="delcomment"&&!confirm("Delete this comment for everyone?"))return;
  if(act==="ban"&&!confirm(`Ban ${nameOf(uid)}? They're signed out, can't sign back in, and their videos disappear for everyone.`))return;
  b.disabled=true;
  let error;
  if(act==="hide"||act==="restore")({error}=await db.rpc("admin_set_hidden",{vid,hide:act==="hide"}));
  else if(act==="dismiss")({error}=await(rids?db.from("reports").delete().in("id",rids):db.from("reports").delete().eq("video_id",vid)));
  else if(act==="delcomment"){({error}=await db.rpc("admin_delete_comment",{cid:row.dataset.cid}));if(!error)await db.from("reports").delete().in("id",rids);}
  else ({error}=await db.rpc("admin_set_banned",{uid,ban:act==="ban"}));
  if(error){b.disabled=false;toast(/admins cannot/i.test(error.message)?"Admins can't be banned":"Couldn't do that: "+error.message);return;}
  if(act==="ban"||act==="unban"){if(profiles[uid])profiles[uid].banned_at=act==="ban"?new Date().toISOString():null;}
  toast({hide:"Video hidden",restore:"Video restored",dismiss:"Reports dismissed",delcomment:"Comment deleted",ban:`${nameOf(uid)} banned`,unban:`${nameOf(uid)} unbanned`}[act]);
  if(adminTab==="users")renderAdminUsers(document.querySelector("#admUserQ input")?.value||"");else renderAdmin();
});

$("inboxList").addEventListener("click",e=>{
  const f=e.target.closest("[data-action=follow]");
  if(f){e.stopPropagation();toggleFollow(f.dataset.uid);f.remove();return;}
  if(e.target.closest("[data-tag],[data-mention]"))return;
  const row=e.target.closest("[data-open]");if(!row)return;
  const [kind,id]=row.dataset.open.split(/:(.*)/);
  if(kind==="v")jumpToVideo(id);else openUserProfile(id);
});
$("inboxList").addEventListener("keydown",e=>{if(e.key==="Enter"&&e.target.matches("[data-open]"))e.target.click();});

// ---------- Edit profile ----------
function openProfile(){go("#/settings");}
let avatarCropSource=null,avatarCropURL=null;
let avatarCropX=0,avatarCropY=0,avatarCropZoom=1,avatarCropBaseScale=1;
const avatarCropPointers=new Map();
let avatarCropGesture=null;
let avatarCropLoadId=0;
const AVATAR_MAX_ZOOM=4;

// Usernames can change once every 7 days; returns when the next change is allowed, or null if it is now.
function usernameUnlocksAt(p){
  if(!p?.username_changed_at)return null;
  const t=new Date(new Date(p.username_changed_at).getTime()+7*864e5);
  return t>new Date()?t:null;
}
// Wide screens: every section stays open and the menu on the left jumps between them.
const wideSettings=matchMedia("(min-width:1000px)");
function syncSettingsLayout(){document.querySelectorAll(".set-fold").forEach(d=>{if(wideSettings.matches)d.open=true;});}
wideSettings.addEventListener?.("change",syncSettingsLayout);
document.querySelectorAll(".set-fold>summary").forEach(sm=>sm.addEventListener("click",e=>{if(wideSettings.matches)e.preventDefault();}));
document.querySelector(".set-nav").addEventListener("click",e=>{
  const b=e.target.closest("[data-go]");if(!b)return;
  // Highlight what you picked; sections near the bottom can't scroll to the top, so the scroll alone can't tell.
  setSpyPausedUntil=Date.now()+900;
  document.querySelectorAll(".set-nav [data-go]").forEach(x=>x.classList.toggle("on",x===b));
  $(b.dataset.go)?.scrollIntoView({behavior:matchMedia("(prefers-reduced-motion: reduce)").matches?"auto":"smooth",block:"start"});
});
// Highlight the section you're looking at.
let setSpyPausedUntil=0;
const setSpy=new IntersectionObserver(es=>{
  if(Date.now()<setSpyPausedUntil)return;
  for(const en of es)if(en.isIntersecting)document.querySelectorAll(".set-nav [data-go]").forEach(b=>b.classList.toggle("on",b.dataset.go===en.target.id));
},{root:document.querySelector('[data-page="settings"]'),rootMargin:"0px 0px -70% 0px"});
["foldProfile","foldPassword","setAppearance","pushSection","setInvite"].forEach(id=>$(id)&&setSpy.observe($(id)));
function renderSettings(){
  if(!currentUser)return;
  syncSettingsLayout();
  if(avatarBlobURL){URL.revokeObjectURL(avatarBlobURL);avatarBlobURL=null;}
  const me=profiles[currentUser.id];
  $("profileName").value=me?.username||"";
  $("profileDisplay").value=me?.display_name||"";$("displayCount").textContent=$("profileDisplay").value.length+"/40";
  const next=usernameUnlocksAt(me);
  $("profileName").readOnly=!!next;
  $("usernameHint").textContent=next?`You can change it again on ${next.toLocaleDateString(undefined,{weekday:"long",month:"short",day:"numeric"})}`:me?.username_changed_at?"You can change this once a week":"3–20 letters, numbers or _";
  $("profileBio").value=me?.bio||"";$("bioCount").textContent=$("profileBio").value.length+"/160";
  $("profileLinks").innerHTML="";(me?.links||[]).forEach(addLinkInput);syncLinkAdd();
  $("profilePreview").innerHTML=avatarHTML(me||{username:currentUser.email},"lg");
  $("setMe").innerHTML=`${avatarHTML(me||{username:currentUser.email},"lg")}<span class="set-txt"><b>${escapeHTML(me?.display_name||"@"+(me?.username||""))}</b><small>${me?.display_name?"@"+escapeHTML(me.username)+" · ":""}View your profile</small></span><svg class="i set-chev"><use href="#i-chev-right"/></svg>`;
  avatarBlob=null;$("avatarFile").value="";
  setMessage("profileStatus","");
  $("passwordForm").reset();setMessage("passwordStatus","");
  markTheme();
  renderPush();
}
// ---------- Theme ----------
const lightQuery=matchMedia("(prefers-color-scheme: light)");
function themeChoice(){try{return localStorage.getItem("myfyp_theme")||"dark"}catch{return "dark"}}
function applyTheme(){
  const c=themeChoice(),t=c==="system"?(lightQuery.matches?"light":"dark"):c;
  document.documentElement.dataset.theme=t;
  document.querySelector('meta[name="theme-color"]').content=t==="light"?"#f6f6f3":"#101114";
}
function markTheme(){document.querySelectorAll("[data-theme-opt]").forEach(b=>b.setAttribute("aria-checked",String(b.dataset.themeOpt===themeChoice())));}
function setTheme(c){try{localStorage.setItem("myfyp_theme",c)}catch{}applyTheme();markTheme();}
lightQuery.addEventListener("change",applyTheme);
applyTheme();
// shortcut: no current-password check yet; add reauthentication if the project turns on "secure password change".
$("passwordForm").addEventListener("submit",async e=>{
  e.preventDefault();
  const pw=$("pwNew").value,btn=$("passwordSave");
  if(pw!==$("pwConfirm").value){setMessage("passwordStatus","The two passwords don't match.","error");$("pwConfirm").focus();return;}
  if(!db||!currentUser)return;
  setBusy(btn,true);setMessage("passwordStatus","");
  const {error}=await db.auth.updateUser({password:pw});
  setBusy(btn,false);
  if(error){setMessage("passwordStatus",/different from the old/i.test(error.message)?"Pick a password you haven't used here before.":error.message,"error");return;}
  $("passwordForm").reset();
  setMessage("passwordStatus","Password updated.","success");
});
function releaseAvatarCrop(){
  if(avatarCropURL)URL.revokeObjectURL(avatarCropURL);
  avatarCropURL=null;avatarCropSource=null;avatarCropPointers.clear();avatarCropGesture=null;
  $("avatarCropImage").removeAttribute("src");
  $("avatarCropPreview").removeAttribute("src");
}
function discardAvatarCrop(){avatarCropLoadId++;releaseAvatarCrop();}
function cropZoom(value){
  avatarCropZoom=Math.max(1,Math.min(AVATAR_MAX_ZOOM,Number(value)||1));
  $("avatarZoom").value=String(avatarCropZoom);
  renderAvatarCrop();
}
function renderAvatarCrop(){
  if(!avatarCropSource)return;
  const stage=$("avatarCropStage"),frame=stage.clientWidth;
  if(!frame)return;
  avatarCropBaseScale=Math.max(frame/avatarCropSource.naturalWidth,frame/avatarCropSource.naturalHeight);
  const imageWidth=avatarCropSource.naturalWidth*avatarCropBaseScale;
  const imageHeight=avatarCropSource.naturalHeight*avatarCropBaseScale;
  const maxX=Math.max(0,(imageWidth*avatarCropZoom-frame)/2);
  const maxY=Math.max(0,(imageHeight*avatarCropZoom-frame)/2);
  avatarCropX=Math.max(-maxX,Math.min(maxX,avatarCropX));
  avatarCropY=Math.max(-maxY,Math.min(maxY,avatarCropY));
  const image=$("avatarCropImage");
  image.style.width=`${imageWidth}px`;
  image.style.transform=`translate(-50%,-50%) translate(${avatarCropX}px,${avatarCropY}px) scale(${avatarCropZoom})`;
  const preview=$("avatarCropPreview"),previewFrame=preview.parentElement.clientWidth,ratio=previewFrame/frame;
  preview.style.width=`${imageWidth*ratio}px`;
  preview.style.transform=`translate(-50%,-50%) translate(${avatarCropX*ratio}px,${avatarCropY*ratio}px) scale(${avatarCropZoom})`;
}
function resetAvatarCrop(){
  avatarCropX=0;avatarCropY=0;cropZoom(1);
}
function cropPointerCenter(points){
  const p=[...points.values()];
  if(p.length===1)return{x:p[0].x,y:p[0].y,distance:0};
  return{x:(p[0].x+p[1].x)/2,y:(p[0].y+p[1].y)/2,distance:Math.hypot(p[0].x-p[1].x,p[0].y-p[1].y)};
}
function beginAvatarCropGesture(){
  if(!avatarCropPointers.size){avatarCropGesture=null;return;}
  const point=cropPointerCenter(avatarCropPointers);
  avatarCropGesture={points:new Map([...avatarCropPointers].map(([id,p])=>[id,{...p}])),offsetX:avatarCropX,offsetY:avatarCropY,zoom:avatarCropZoom,...point};
}
function openAvatarCrop(file){
  const loadId=++avatarCropLoadId;
  if(file.type&&!file.type.startsWith("image/"))throw new Error("Choose an image file.");
  const url=URL.createObjectURL(file),img=new Image();
  img.onload=()=>{
    if(loadId!==avatarCropLoadId){URL.revokeObjectURL(url);return;}
    releaseAvatarCrop();
    avatarCropSource=img;avatarCropURL=url;
    $("avatarCropImage").src=url;$("avatarCropPreview").src=url;
    avatarCropX=0;avatarCropY=0;avatarCropZoom=1;
    $("avatarZoom").value="1";
    openModal("avatarCropModal");
    requestAnimationFrame(renderAvatarCrop);
  };
  img.onerror=()=>{
    URL.revokeObjectURL(url);
    if(loadId===avatarCropLoadId)setMessage("profileStatus","Couldn't read that image. Choose a different file.","error");
  };
  img.src=url;
}
$("avatarFile").addEventListener("change",()=>{
  const input=$("avatarFile"),file=input.files[0];
  input.value="";
  if(!file)return;
  setMessage("profileStatus","");
  try{openAvatarCrop(file);}
  catch(err){setMessage("profileStatus",err.message,"error");}
});
$("avatarCropStage").addEventListener("pointerdown",e=>{
  if(!avatarCropSource)return;
  e.preventDefault();
  $("avatarCropStage").setPointerCapture(e.pointerId);
  avatarCropPointers.set(e.pointerId,{x:e.clientX,y:e.clientY});
  beginAvatarCropGesture();
});
$("avatarCropStage").addEventListener("pointermove",e=>{
  if(!avatarCropPointers.has(e.pointerId)||!avatarCropGesture)return;
  avatarCropPointers.set(e.pointerId,{x:e.clientX,y:e.clientY});
  const current=cropPointerCenter(avatarCropPointers),start=avatarCropGesture;
  if(avatarCropPointers.size===1){
    const origin=start.points.get(e.pointerId);
    avatarCropX=start.offsetX+current.x-origin.x;avatarCropY=start.offsetY+current.y-origin.y;
  }else{
    cropZoom(start.zoom*(current.distance/Math.max(1,start.distance)));
    avatarCropX=start.offsetX+current.x-start.x;
    avatarCropY=start.offsetY+current.y-start.y;
  }
  renderAvatarCrop();
});
function endAvatarCropPointer(e){
  if(!avatarCropPointers.has(e.pointerId))return;
  avatarCropPointers.delete(e.pointerId);
  beginAvatarCropGesture();
}
$("avatarCropStage").addEventListener("pointerup",endAvatarCropPointer);
$("avatarCropStage").addEventListener("pointercancel",endAvatarCropPointer);
$("avatarCropStage").addEventListener("keydown",e=>{
  const step=e.shiftKey?40:12;
  if(e.key==="ArrowLeft")avatarCropX-=step;
  else if(e.key==="ArrowRight")avatarCropX+=step;
  else if(e.key==="ArrowUp")avatarCropY-=step;
  else if(e.key==="ArrowDown")avatarCropY+=step;
  else if(e.key==="+"||e.key==="=")cropZoom(avatarCropZoom+.1);
  else if(e.key==="-")cropZoom(avatarCropZoom-.1);
  else if(e.key==="Home")resetAvatarCrop();
  else return;
  e.preventDefault();renderAvatarCrop();
});
$("avatarZoom").addEventListener("input",e=>cropZoom(e.target.value));
$("avatarZoomOut").addEventListener("click",()=>cropZoom(avatarCropZoom-.2));
$("avatarZoomIn").addEventListener("click",()=>cropZoom(avatarCropZoom+.2));
$("avatarCropReset").addEventListener("click",resetAvatarCrop);
window.addEventListener("resize",renderAvatarCrop);
$("avatarCropCancel").addEventListener("click",()=>closeModal("avatarCropModal"));
$("avatarCropSave").addEventListener("click",()=>{
  if(!avatarCropSource)return;
  const frame=$("avatarCropStage").clientWidth,effectiveScale=avatarCropBaseScale*avatarCropZoom;
  const cropSize=frame/effectiveScale;
  const sx=Math.max(0,Math.min(avatarCropSource.naturalWidth-cropSize,(avatarCropSource.naturalWidth-cropSize)/2-avatarCropX/effectiveScale));
  const sy=Math.max(0,Math.min(avatarCropSource.naturalHeight-cropSize,(avatarCropSource.naturalHeight-cropSize)/2-avatarCropY/effectiveScale));
  const outputSize=Math.max(1,Math.min(2048,Math.floor(cropSize)));
  const canvas=document.createElement("canvas");canvas.width=canvas.height=outputSize;
  const context=canvas.getContext("2d");
  if(!context){setMessage("profileStatus","Your browser couldn't prepare this image.","error");return;}
  try{context.drawImage(avatarCropSource,sx,sy,cropSize,cropSize,0,0,outputSize,outputSize);}
  catch{setMessage("profileStatus","Your browser couldn't prepare this image.","error");return;}
  const button=$("avatarCropSave"),cropURL=avatarCropURL;button.disabled=true;
  try{
    canvas.toBlob(blob=>{
      button.disabled=false;
      if(avatarCropURL!==cropURL)return;
      if(!blob){setMessage("profileStatus","Couldn't prepare that image. Please try again.","error");return;}
      if(avatarBlobURL)URL.revokeObjectURL(avatarBlobURL);
      avatarBlob=blob;avatarBlobURL=URL.createObjectURL(blob);
      $("profilePreview").innerHTML=`<img class="av lg" src="${avatarBlobURL}" alt="">`;
      setMessage("profileStatus","Crop ready. Save your profile to apply it.");
      closeModal("avatarCropModal");
    }, "image/webp", .96);
  }catch{
    button.disabled=false;
    setMessage("profileStatus","Couldn't prepare that image. Please try again.","error");
  }
});
$("profileForm").addEventListener("submit",async e=>{
  e.preventDefault();
  if(!db||!currentUser)return;
  const username=$("profileName").value.trim().toLowerCase();
  if(!/^[a-z0-9_]{3,20}$/.test(username)){setMessage("profileStatus","Username: 3–20 letters, numbers or underscores.","error");return;}
  try{readLinkInputs();}catch(err){setMessage("profileStatus",err.message,"error");return;}
  const btn=$("profileSave");
  setBusy(btn,true);setMessage("profileStatus","");
  try{
    let avatar_url=profiles[currentUser.id]?.avatar_url||null;
    if(avatarBlob){
      const extension=avatarBlob.type==="image/webp"?"webp":avatarBlob.type==="image/png"?"png":"jpg";
      const path=`${currentUser.id}/avatar-${crypto.randomUUID()}.${extension}`;
      const {error}=await db.storage.from(BUCKET).upload(path,avatarBlob,{contentType:avatarBlob.type||"image/jpeg",cacheControl:"31536000"});
      if(error)throw error;
      avatar_url=db.storage.from(BUCKET).getPublicUrl(path).data.publicUrl;
    }
    const display_name=$("profileDisplay").value.replace(/\s+/g," ").trim()||null;
    const links=readLinkInputs();
    const {data,error}=await db.from("profiles").upsert({id:currentUser.id,username,display_name,avatar_url,bio:$("profileBio").value.trim()||null,links}).select().single();
    if(error){
      const when=/Next change: (\S+)/.exec(error.message||"");
      throw error.code==="23505"?new Error("That username is taken."):when?new Error(`You can change your username once a week. Try again on ${new Date(when[1]).toLocaleDateString(undefined,{weekday:"long",month:"short",day:"numeric"})}.`):error;
    }
    profiles[currentUser.id]=data;
    renderAvatarBtn();
    if(avatarBlobURL){URL.revokeObjectURL(avatarBlobURL);avatarBlobURL=null;}
    avatarBlob=null;
    toast("Profile saved");go("#/me");
  }catch(err){setMessage("profileStatus",err.message,"error");}
  finally{setBusy(btn,false);}
});

// ---------- Upload ----------
const ALLOWED=["video/mp4","video/webm","video/quicktime"];
const EXT={"video/mp4":"mp4","video/webm":"webm","video/quicktime":"mov"};
let pending=null;

function openUpload(){go("#/upload");}
let uploadSoundId=null;
function setUploadSound(id){
  uploadSoundId=id;
  const chip=$("uploadSound"),src=id&&soundSources[id];
  chip.hidden=!src;
  chip.innerHTML=src?`${icon("music")}<div><b>original sound · ${escapeHTML(nameOf(src.user_id))}</b><small>Replaces your video's own audio.</small></div><button type="button" onclick="setUploadSound(null)" aria-label="Remove sound">${icon("x")}</button>`:"";
}
function useSound(id){
  if(!currentUser){openAuth();return;}
  setUploadSound(id);go("#/upload");
}
function renderUploadPage(){
  const tags=[...new Set([...trendingTags().map(t=>"#"+t[0]),"#fyp","#myday","#funny","#tutorial","#travel"])].slice(0,6);
  $("tagSuggestions").innerHTML=tags.map(t=>`<button type="button">${escapeHTML(t)}</button>`).join("");
  if(!pending)setMessage("uploadStatus","");
  $("uploadButton").disabled=!pending;
  const v=$("uploadPreview");if(!v.hidden)v.play().catch(()=>{});
}
// Shows the chosen file playing in the drop area.
function setUploadPreview(file){
  const v=$("uploadPreview");
  if(v.dataset.url)URL.revokeObjectURL(v.dataset.url);
  delete v.dataset.url;
  $("dropzone").classList.toggle("has-file",!!file);
  if(!file){v.hidden=true;v.removeAttribute("src");v.load();return;}
  v.dataset.url=URL.createObjectURL(file);
  v.src=v.dataset.url;v.hidden=false;v.play().catch(()=>{});
}

// Asks the media-upload Edge Function to sign an upload (or delete a file); returns its JSON or throws its message.
async function media(action,payload){
  const {data,error}=await db.functions.invoke("media-upload",{body:{action,...payload}});
  if(error){let msg=error.message;try{msg=(await error.context.json()).error||msg}catch{}throw new Error(msg);}
  return data;
}

function xhrUpload(file,url,fields,onProgress,job){
  return new Promise((resolve,reject)=>{
    const xhr=new XMLHttpRequest();
    job.cancel=()=>xhr.abort();
    xhr.open("POST",url);
    xhr.upload.onprogress=e=>{if(e.lengthComputable)onProgress(e.loaded/e.total*100)};
    xhr.onload=()=>{
      let res={};try{res=JSON.parse(xhr.responseText)}catch{}
      if(xhr.status>=200&&xhr.status<300)return resolve(res);
      const err=new Error(res.error?.message||"Upload failed ("+xhr.status+")");err.status=xhr.status;reject(err);
    };
    xhr.onerror=()=>{const err=new Error("Network error");err.status=0;reject(err)};
    xhr.onabort=()=>{const err=new Error("Cancelled");err.cancelled=true;reject(err)};
    const form=new FormData();
    Object.entries(fields).forEach(([k,v])=>form.append(k,v));
    form.append("file",file);
    xhr.send(form);
  });
}

// Re-recording in the browser drops frames and caps at 30 fps, so only do it when a file is over Cloudinary's 100 MB limit.
const MAX_CLOUDINARY_SIZE=100*1024*1024;
const OPT_MIN=95*1024*1024, OPT_MAX_SECONDS=120, OPT_LONG_SIDE=1280;
const OPTIMIZE=true;
function shouldOptimize(file){
  return OPTIMIZE&&file.size>OPT_MIN&&typeof MediaRecorder!=="undefined"
    &&!!HTMLCanvasElement.prototype.captureStream&&!!(window.AudioContext||window.webkitAudioContext);
}
function compressVideo(file,job,onProgress){
  return new Promise((resolve,reject)=>{
    const url=URL.createObjectURL(file);
    const video=document.createElement("video");
    video.playsInline=true;video.preload="auto";video.src=url;
    let ac,rec,done=false,timer;
    const cleanup=()=>{clearTimeout(timer);video.pause();video.removeAttribute("src");video.load();URL.revokeObjectURL(url);if(ac)ac.close().catch(()=>{});};
    const fail=err=>{if(done)return;done=true;try{if(rec&&rec.state!=="inactive")rec.stop()}catch{}cleanup();reject(err);};
    job.cancel=()=>{const e=new Error("Cancelled");e.cancelled=true;fail(e)};
    video.onerror=()=>fail(new Error("Cannot read video"));
    video.onloadedmetadata=()=>{
      const dur=video.duration;
      if(!isFinite(dur)||dur>OPT_MAX_SECONDS||!video.videoWidth)return fail(new Error("skip"));
      const scale=Math.min(1,OPT_LONG_SIDE/Math.max(video.videoWidth,video.videoHeight));
      const w=Math.round(video.videoWidth*scale/2)*2,h=Math.round(video.videoHeight*scale/2)*2;
      const canvas=document.createElement("canvas");canvas.width=w;canvas.height=h;
      const ctx=canvas.getContext("2d");
      const mime=["video/mp4;codecs=avc1.42E01E,mp4a.40.2","video/webm;codecs=vp9,opus","video/webm;codecs=vp8,opus","video/webm"].find(m=>MediaRecorder.isTypeSupported(m));
      if(!mime)return fail(new Error("unsupported"));
      ac=new (window.AudioContext||window.webkitAudioContext)();
      const dest=ac.createMediaStreamDestination();
      ac.createMediaElementSource(video).connect(dest);
      const stream=canvas.captureStream(30);
      dest.stream.getAudioTracks().forEach(t=>stream.addTrack(t));
      rec=new MediaRecorder(stream,{mimeType:mime,videoBitsPerSecond:2500000,audioBitsPerSecond:128000});
      const chunks=[];
      rec.ondataavailable=e=>{if(e.data.size)chunks.push(e.data)};
      rec.onstop=()=>{
        if(done)return;done=true;
        const type=mime.split(";")[0];
        const out=new File(chunks,file.name.replace(/\.[^.]+$/,"")+"."+EXT[type],{type});
        cleanup();
        resolve(out.size<file.size*0.9?out:file);
      };
      video.onended=()=>{if(rec.state!=="inactive")rec.stop()};
      const draw=()=>{
        if(done)return;
        ctx.drawImage(video,0,0,w,h);
        onProgress(video.currentTime/dur*100);
        if(video.requestVideoFrameCallback)video.requestVideoFrameCallback(draw);else requestAnimationFrame(draw);
      };
      timer=setTimeout(()=>fail(new Error("timeout")),(dur*2+20)*1000);
      ac.resume().then(()=>video.play()).then(()=>{rec.start(1000);draw()}).catch(fail);
    };
  });
}

function startUpload(file){
  const job={file,path:"",percent:0,state:"uploading",stage:"uploading",cancel(){}};
  const onProgress=p=>{job.percent=Math.round(p);if(pending===job)showProgress(job);};
  job.promise=(async()=>{
    try{
      let body=file;
      if(shouldOptimize(file)){
        job.stage="optimizing";
        try{body=await compressVideo(file,job,onProgress)}
        catch(err){if(err.cancelled)throw err;body=file}
        job.stage="uploading";job.percent=0;
        if(pending===job)showProgress(job);
      }
      if(!CLOUDINARY_CLOUD)throw new Error("Video storage isn't set up yet.");
      if(body.size>MAX_CLOUDINARY_SIZE)throw new Error("This video is still over 100 MB after optimization. Videos over 2 minutes may need to be shortened before uploading.");
      const {url,fields}=await media("sign",{type:body.type,size:body.size});
      const res=await xhrUpload(body,url,fields,onProgress,job);
      job.path=`${res.public_id}.${res.format}`;
      job.state="done";
    }catch(err){job.state=err.cancelled?"cancelled":"failed";throw err;}
  })();
  job.promise.catch(()=>{});

  return job;
}

function showProgress(job){
  $("progress").hidden=false;
  $("progressBar").style.width=job.percent+"%";
  setMessage("uploadStatus",job.state==="done"
    ?"Video uploaded. Add a title and publish."
    :`${job.stage==="optimizing"?"Optimizing video":"Uploading"}… ${job.percent}%`);
}

function discardPending(){
  const job=pending;pending=null;
  if(!job)return;
  if(job.state==="uploading")job.cancel();
  else if(job.state==="done"&&db){
    media("delete",{path:job.path}).catch(()=>{});
  }
}

$("title").addEventListener("input",()=>{$("titleCount").textContent=`${$("title").value.length}/160`;});
$("tagSuggestions").addEventListener("click",e=>{
  const b=e.target.closest("button");if(!b)return;
  const t=$("title"),add=b.textContent;
  if(t.value.includes(add)||t.value.length+add.length+1>160)return;
  t.value=(t.value.trim()+" "+add).trim()+" ";
  t.dispatchEvent(new Event("input"));t.focus();
});

function updateDropLabel(){
  const f=$("videoFile").files[0];
  $("dropLabel").innerHTML=f
    ?`<span class="file-name">${escapeHTML(f.name)}</span><small>${(f.size/1024/1024).toFixed(1)} MB · tap to change</small>`
    :`<strong>Drop a video</strong>`;
}

$("videoFile").addEventListener("change",()=>{
  if($("videoFile").files.length>1){
    const files=[...$("videoFile").files];$("videoFile").value="";
    discardPending();updateDropLabel();setUploadPreview(null);$("uploadButton").disabled=true;
    bulkAdd(files);return;
  }
  discardPending();
  updateDropLabel();
  const file=$("videoFile").files[0];
  setUploadPreview(file&&ALLOWED.includes(file.type)?file:null);
  $("uploadButton").disabled=!file;
  if(!file){$("progress").hidden=true;setMessage("uploadStatus","");return;}
  if(!currentUser){openAuth();return;}
  if(file.size>MAX_SIZE){setMessage("uploadStatus","That file is larger than 1 GB.","error");return;}
  if(!ALLOWED.includes(file.type)){setMessage("uploadStatus","Please choose an MP4, WebM or MOV video.","error");return;}
  const job=pending=startUpload(file);
  showProgress(job);
  job.promise.then(()=>{if(pending===job)showProgress(job);})
    .catch(err=>{if(pending===job&&!err.cancelled)setMessage("uploadStatus","Upload failed: "+err.message+" Press Publish to retry.","error");});
});

["dragenter","dragover"].forEach(ev=>$("dropzone").addEventListener(ev,()=>$("dropzone").classList.add("drag")));
["dragleave","drop"].forEach(ev=>$("dropzone").addEventListener(ev,()=>$("dropzone").classList.remove("drag")));

$("uploadForm").addEventListener("submit",async e=>{
  e.preventDefault();
  if(!currentUser||!db)return;
  if(!pending){setMessage("uploadStatus","Choose a video file first.","error");return;}
  const title=$("title").value.trim();
  const description=null;
  if(!title)return;
  if(pending.state==="failed"||pending.state==="cancelled")pending=startUpload(pending.file);
  const job=pending;
  const button=$("uploadButton");
  setBusy(button,true);
  try{
    if(job.state==="uploading")setMessage("uploadStatus",`Finishing upload… ${job.percent}%`);
    await job.promise;
    setMessage("uploadStatus","Publishing…");
    const sound=uploadSoundId&&soundSources[uploadSoundId];
    const {error}=await db.from("videos").insert({user_id:currentUser.id,title,description,storage_path:job.path,sound_id:sound?uploadSoundId:null});
    if(error)throw error;
    if(sound){await media("sound",{path:job.path,sound:sound.storage_path}).catch(()=>{});setUploadSound(null);}
    pending=null;
    $("uploadForm").reset();
    updateDropLabel();
    setUploadPreview(null);
    $("titleCount").textContent="0/160";
    $("progress").hidden=true;
    $("uploadButton").disabled=true;
    setMessage("uploadStatus","");
    go("#/");
    toast("Your video is live");
    buzz(12);
    loadVideos().then(()=>$("feed").scrollTo({top:0,behavior:"smooth"}));
  }catch(error){
    setMessage("uploadStatus","Upload failed: "+error.message,"error");
    button.disabled=false;
  }
  finally{button.classList.remove("busy");if(pending)button.disabled=false;}
});

window.addEventListener("beforeunload",e=>{
  if(pending&&pending.state==="uploading"){e.preventDefault();e.returnValue="";}
});


// ---------- Bulk upload ----------
// Picking several videos uploads them straight away (3 at a time) while captions are edited.
// "Post all" publishes them in list order, each one as soon as its upload has finished.
const BULK_MAX=100,BULK_PARALLEL=3;
let bulkItems=[],bulkSeq=0,bulkPosting=false,bulkTimer=0;
const fmtMB=b=>b>=1024**3?(b/1024**3).toFixed(1)+" GB":(b/1024**2).toFixed(1)+" MB";
// "my_video-title (1).mp4" -> "my video title"
const captionFromName=n=>n.replace(/\.[^.]+$/,"").replace(/\s*\(\d+\)$/,"").replace(/[_]+/g," ").replace(/\s+/g," ").trim().slice(0,160);
function bulkAdd(files){
  if(!currentUser){openAuth();return;}
  const room=BULK_MAX-bulkItems.filter(i=>i.state!=="posted").length;
  let skipped=0;
  for(const file of files.slice(0,Math.max(0,room))){
    const item={k:++bulkSeq,file,caption:captionFromName(file.name),state:"queued",percent:0,job:null,error:""};
    if(!ALLOWED.includes(file.type)){item.state="failed";item.error="Not an MP4, WebM or MOV video";}
    else if(file.size>MAX_SIZE){item.state="failed";item.error="Larger than 1 GB";}
    bulkReset(item);
    bulkItems.push(item);
  }
  skipped=files.length-Math.max(0,room);
  if(skipped>0)toast(`You can add up to ${BULK_MAX} at a time, so ${skipped} weren't added`);
  $("uploadForm").hidden=true;$("bulk").hidden=false;
  bulkRender();bulkPump();bulkThumbs();
  clearInterval(bulkTimer);bulkTimer=setInterval(bulkProgress,300);
}
// Each item gets a promise that settles when its upload finishes (renewed on retry).
function bulkReset(item){
  item.done=new Promise((res,rej)=>{item.resolve=res;item.reject=rej;});
  item.done.catch(()=>{});
}
function bulkPump(){
  const active=bulkItems.filter(i=>i.state==="uploading");
  // Very large files are re-encoded in the browser first, which is heavy: let those run alone.
  if(active.some(i=>shouldOptimize(i.file)))return;
  for(const item of bulkItems){
    if(item.state!=="queued")continue;
    const heavy=shouldOptimize(item.file);
    if(active.length>=BULK_PARALLEL||(heavy&&active.length))break;
    item.state="uploading";item.job=startUpload(item.file);active.push(item);
    item.job.promise.then(()=>{item.state="uploaded";item.resolve();},err=>{
      item.state=err.cancelled?"removed":"failed";item.error=err.cancelled?"":err.message;item.reject(err);
    }).finally(()=>{bulkRow(item);bulkProgress();bulkPump();});
    if(heavy)break;
  }
  bulkProgress();
}
function bulkRowHTML(i){
  return `<li class="bulk-item" data-k="${i.k}">
    <span class="bi-thumb">${i.thumb?`<img src="${i.thumb}" alt="">`:icon("film")}</span>
    <div class="bi-main">
      <textarea class="input bi-cap" maxlength="160" rows="2" aria-label="Caption for ${escapeHTML(i.file.name)}" placeholder="Caption… add #hashtags"${i.state==="posted"||i.state==="posting"?" disabled":""}>${escapeHTML(i.caption)}</textarea>
      <div class="bi-meta"><span class="bi-state"></span><span>${fmtMB(i.file.size)}</span></div>
      <div class="bi-bar"><i></i></div>
    </div>
    <button class="icon-btn bi-x" type="button" aria-label="Remove ${escapeHTML(i.file.name)}">${icon("x")}</button>
  </li>`;
}
function bulkRender(){$("bulkList").innerHTML=bulkItems.filter(i=>i.state!=="removed").map(bulkRowHTML).join("");bulkItems.forEach(bulkRow);bulkProgress();}
const BULK_LABEL={queued:"Waiting",uploading:"Uploading",uploaded:"Uploaded",posting:"Posting…",posted:"Posted ✓",failed:"Failed"};
function bulkRow(i){
  const el=$("bulkList").querySelector(`[data-k="${i.k}"]`);
  if(!el)return;
  el.dataset.state=i.state;
  const st=el.querySelector(".bi-state");
  st.textContent=i.state==="uploading"?`${i.job?.stage==="optimizing"?"Optimizing":"Uploading"} ${i.job?.percent||0}%`
    :i.state==="failed"?`Failed: ${i.error||"try again"}`:BULK_LABEL[i.state]||"";
  el.querySelector(".bi-bar i").style.width=(i.state==="uploading"?i.job?.percent||0:["uploaded","posting","posted"].includes(i.state)?100:0)+"%";
  if(i.state==="failed"&&!el.querySelector(".bi-retry")&&ALLOWED.includes(i.file.type)&&i.file.size<=MAX_SIZE)
    st.insertAdjacentHTML("afterend",`<button class="bi-retry" type="button">Retry</button>`);
  if(i.state!=="failed")el.querySelector(".bi-retry")?.remove();
  el.querySelector(".bi-cap").disabled=i.state==="posted"||i.state==="posting";
}
function bulkProgress(){
  const live=bulkItems.filter(i=>i.state!=="removed");
  const n=live.length,posted=live.filter(i=>i.state==="posted").length,failed=live.filter(i=>i.state==="failed").length;
  const total=live.reduce((a,i)=>a+i.file.size,0)||1;
  const sent=live.reduce((a,i)=>a+i.file.size*(["uploaded","posting","posted"].includes(i.state)?1:i.state==="uploading"?(i.job?.percent||0)/100:0),0);
  $("bulkCount").textContent=`${n} video${n===1?"":"s"}`;
  $("bulkSummary").textContent=` · ${fmtMB(total)} · ${Math.round(sent/total*100)}% uploaded${posted?` · ${posted} posted`:""}${failed?` · ${failed} failed`:""}`;
  $("bulkBar").style.width=(sent/total*100)+"%";
  live.forEach(i=>{if(i.state==="uploading")bulkRow(i);});
  const left=live.filter(i=>i.state!=="posted"&&i.state!=="failed").length;
  $("bulkPost").disabled=bulkPosting||!left;
  $("bulkPost").innerHTML=bulkPosting?`${icon("send")}Posting ${posted+1} of ${posted+left}…`:`${icon("send")}Post ${left} ${left===1?"video":"videos"}`;
}
// Small preview frames, made one at a time so a big batch doesn't decode dozens of videos at once.
let bulkThumbBusy=false;
async function bulkThumbs(){
  if(bulkThumbBusy)return;bulkThumbBusy=true;
  for(const i of bulkItems){
    if(i.thumb||i.state==="removed"||i.state==="failed")continue;
    i.thumb=await videoThumb(i.file).catch(()=>"");
    const t=$("bulkList").querySelector(`[data-k="${i.k}"] .bi-thumb`);
    if(t&&i.thumb)t.innerHTML=`<img src="${i.thumb}" alt="">`;
  }
  bulkThumbBusy=false;
}
function videoThumb(file){
  return new Promise((resolve,reject)=>{
    const v=document.createElement("video"),url=URL.createObjectURL(file);
    const done=x=>{URL.revokeObjectURL(url);v.removeAttribute("src");v.load();x();};
    v.muted=true;v.playsInline=true;v.preload="metadata";v.src=url;
    v.onloadedmetadata=()=>{v.currentTime=Math.min(0.5,(v.duration||1)/2);};
    v.onseeked=()=>{
      const c=document.createElement("canvas"),w=96,h=Math.round(w*(v.videoHeight/v.videoWidth||16/9));
      c.width=w;c.height=Math.min(h,192);c.getContext("2d").drawImage(v,0,0,c.width,c.height);
      const d=c.toDataURL("image/jpeg",.7);done(()=>resolve(d));
    };
    v.onerror=()=>done(()=>reject(new Error("no preview")));
    setTimeout(()=>done(()=>reject(new Error("timeout"))),8000);
  });
}
async function bulkPostAll(){
  if(bulkPosting||!currentUser)return;
  bulkPosting=true;bulkProgress();
  const extra=$("bulkTags").value.trim();
  let posted=0;
  for(const i of bulkItems){
    if(["posted","removed","failed"].includes(i.state))continue;
    try{await i.done;}catch{continue;} // failed uploads stay in the list with a Retry button
    if(i.state==="removed")continue;
    const caption=(i.caption.trim()||captionFromName(i.file.name)||"New video");
    const title=(extra&&!caption.includes(extra)?`${caption} ${extra}`:caption).slice(0,160);
    i.state="posting";bulkRow(i);
    const {error}=await db.from("videos").insert({user_id:currentUser.id,title,description:null,storage_path:i.job.path,sound_id:null});
    if(error){i.state="failed";i.error=error.message;} // the upload itself is fine: Retry just posts again
    else{i.state="posted";posted++;}
    bulkRow(i);bulkProgress();
  }
  bulkPosting=false;bulkProgress();
  const failed=bulkItems.filter(i=>i.state==="failed").length;
  if(posted)toast(`${posted} video${posted===1?"":"s"} posted${failed?` · ${failed} need${failed===1?"s":""} a retry`:""}`);
  if(!failed&&posted){bulkClose();go("#/");loadVideos().then(()=>$("feed").scrollTo({top:0,behavior:"smooth"}));}
  else if(posted)loadVideos();
}
function bulkClose(){
  clearInterval(bulkTimer);bulkItems=[];$("bulkList").innerHTML="";$("bulkTags").value="";
  $("bulk").hidden=true;$("uploadForm").hidden=false;
}
function bulkRemove(i){
  if(i.state==="uploading")i.job?.cancel();
  else if(i.state==="uploaded"&&i.job?.path)media("delete",{path:i.job.path}).catch(()=>{}); // don't leave unused files behind
  if(i.state!=="posted")i.state="removed";
  $("bulkList").querySelector(`[data-k="${i.k}"]`)?.remove();
  bulkPump();bulkProgress();
  if(!bulkItems.some(x=>x.state!=="removed"&&x.state!=="posted"))bulkClose();
}
$("bulkList").addEventListener("input",e=>{
  const ta=e.target.closest(".bi-cap");if(!ta)return;
  const i=bulkItems.find(x=>x.k===+ta.closest("[data-k]").dataset.k);if(i)i.caption=ta.value;
});
$("bulkList").addEventListener("click",e=>{
  const li=e.target.closest("[data-k]");if(!li)return;
  const i=bulkItems.find(x=>x.k===+li.dataset.k);if(!i)return;
  if(e.target.closest(".bi-x"))bulkRemove(i);
  else if(e.target.closest(".bi-retry")){
    i.error="";bulkReset(i);
    if(i.job?.state==="done"){i.state="uploaded";i.resolve();}else{i.state="queued";i.job=null;}
    bulkRow(i);bulkPump();
  }
});
$("bulkMore").addEventListener("change",()=>{const f=[...$("bulkMore").files];$("bulkMore").value="";bulkAdd(f);});
$("bulkPost").addEventListener("click",bulkPostAll);
$("bulkCancel").addEventListener("click",()=>{
  if(bulkPosting)return;
  if(bulkItems.some(i=>["uploading","uploaded","queued"].includes(i.state))&&!confirm("Cancel all uploads that haven't been posted?"))return;
  [...bulkItems].forEach(i=>{if(i.state!=="posted")bulkRemove(i);});
  bulkClose();
});
window.addEventListener("beforeunload",e=>{
  if(bulkItems.some(i=>["queued","uploading","uploaded","posting"].includes(i.state))){e.preventDefault();e.returnValue="";}
});

// ---------- Search ----------
let searchTimer=null,searchSeq=0;
function openSearch(){go("#/search");}
function renderSearchPage(){runSearch();if(matchMedia("(pointer:fine)").matches)setTimeout(()=>$("searchInput").focus(),50);}
// A leading # or @ jumps to the Hashtags or Accounts tab as you type it.
let searchPrefix="";
function searchVideos(){
  const p=$("searchInput").value.trim()[0];
  const pre=p==="#"||p==="@"?p:"";
  if(pre!==searchPrefix){searchPrefix=pre;if(pre)searchTab=pre==="#"?"tags":"accounts";}
  clearTimeout(searchTimer);searchTimer=setTimeout(runSearch,200);
}
const RECENT_KEY="myfyp_recent";
function recentSearches(){try{return JSON.parse(localStorage.getItem(RECENT_KEY))||[]}catch{return []}}
function rememberSearch(q){
  q=q.trim();if(!q)return;
  try{localStorage.setItem(RECENT_KEY,JSON.stringify([q,...recentSearches().filter(r=>r!==q)].slice(0,6)));}catch{}
}
function searchFor(q){$("searchInput").value=q;rememberSearch(q);runSearch();}
// Hashtags used across loaded videos, most used first: [[tag, count], ...]
function trendingTags(limit=5){
  const counts={};
  allVideos.forEach(v=>{
    const tags=new Set(((v.title||"")+" "+(v.description||"")).toLowerCase().match(/#[\p{L}\p{N}_]+/gu)||[]);
    tags.forEach(t=>{counts[t.slice(1)]=(counts[t.slice(1)]||0)+1;});
  });
  return Object.entries(counts).sort((a,b)=>b[1]-a[1]).slice(0,limit);
}
function creatorHTML(p){
  return `<button class="ucard" onclick="openUserProfile('${escapeHTML(p.id)}')">${avatarHTML(p,"lg")}<span>@${escapeHTML(p.username)}</span></button>`;
}
const section=(label,body,extra="")=>`<div class="section-label"><span>${label}</span>${extra}</div>${body}`;
async function runSearch(){
  clearTimeout(searchTimer);
  const raw=$("searchInput").value.trim();
  $("clearQ").hidden=!raw;
  const q=raw.replace(/^[#@]/,"");
  const seq=++searchSeq;
  const box=$("searchBody");
  if(!raw){searchTab="top";searchPrefix="";}
  if(!q){
    $("searchTabs").hidden=true;box.classList.remove("stale");
    const recent=recentSearches();
    const tags=trendingTags();
    const seen=new Set(),creators=[];
    allVideos.forEach(v=>{
      if(seen.has(v.user_id)||(currentUser&&v.user_id===currentUser.id)||following.has(v.user_id)||!profiles[v.user_id])return;
      seen.add(v.user_id);creators.push(profiles[v.user_id]);
    });
    const score=v=>{const s=stats[String(v.id)]||{};return (s.views||0)+5*(s.likes||0)+10*(s.comments||0);};
    const popular=[...allVideos].sort((a,b)=>score(b)-score(a)).slice(0,12);
    box.innerHTML=
      (recent.length?section("Recent",`<div class="chips">${recent.map(r=>`<button class="chip" data-q="${escapeHTML(r)}">${icon("history")}${escapeHTML(r)}</button>`).join("")}</div>`,`<button onclick="localStorage.removeItem(RECENT_KEY);runSearch()">Clear</button>`):"")
      +(tags.length?section("Trending now",`<div class="trend-list">${tags.map(([t,n])=>`<button class="trend" data-q="#${escapeHTML(t)}"><span class="hash">#</span><span class="t"><b>${escapeHTML(t)}</b><small>${n} video${n===1?"":"s"}</small></span>${icon("chev-right")}</button>`).join("")}</div>`):"")
      +(creators.length?section("Creators to follow",`<div class="users">${creators.slice(0,12).map(creatorHTML).join("")}</div>`):"")
      +(popular.length?section("Popular",`<div class="video-grid">${popular.map(tileHTML).join("")}</div>`)
        :emptyNote("film","Nothing here yet","Be the first to upload a video."));
    return;
  }
  const needle=q.toLowerCase();
  if(searchData?.key!==needle){
    if(box.firstElementChild&&$("searchTabs").hidden===false)box.classList.add("stale");else box.innerHTML=gridNote("Searching…");
    const data=await fetchSearch(q);
    if(seq!==searchSeq)return;
    searchData=data;
  }
  box.classList.remove("stale");
  drawSearch(raw);
}
const SEARCH_TABS=[["top","Top"],["videos","Videos"],["accounts","Accounts"],["sounds","Sounds"],["tags","Hashtags"]];
let searchTab="top",searchData=null;
async function fetchSearch(q){
  const needle=q.toLowerCase(),safe=q.replace(/[%,()*\\]/g," ").trim();
  const local=()=>allVideos.filter(v=>((v.title||"")+" "+(v.description||"")).toLowerCase().includes(needle));
  let videos=[],people=[],tagRows=[];
  if(db&&safe){
    try{
      const [vids,ppl,tg]=await Promise.all([
        liveVideos(()=>db.from("videos").select("*").or(`title.ilike.%${safe}%,description.ilike.%${safe}%`).order("created_at",{ascending:false}).limit(40)),
        db.from("profiles").select("*").or(`username.ilike.%${safe}%,display_name.ilike.%${safe}%`).limit(20),
        liveVideos(()=>db.from("videos").select("title,description").or(`title.ilike.%#${safe}%,description.ilike.%#${safe}%`).limit(300))
      ]);
      videos=vids.error?local():(vids.data||[]);
      people=(ppl.data||[]).filter(p=>!blocked.has(p.id));
      tagRows=tg.data||[];
    }catch{videos=local();}
  }else{videos=local();tagRows=videos;}
  videos=videos.filter(v=>!blocked.has(v.user_id));
  people.forEach(p=>{profiles[p.id]=p;});
  // Accounts that start with the query come first.
  people.sort((a,b)=>(b.username.toLowerCase().startsWith(needle)-a.username.toLowerCase().startsWith(needle))||a.username.length-b.username.length);
  // Hashtags: tags that start with the query, by how many videos use them.
  const counts={};
  tagRows.forEach(v=>new Set(((v.title||"")+" "+(v.description||"")).toLowerCase().match(/#[\p{L}\p{N}_]+/gu)||[]).forEach(t=>{t=t.slice(1);if(t.startsWith(needle))counts[t]=(counts[t]||0)+1;}));
  const tags=Object.entries(counts).sort((a,b)=>b[1]-a[1]||a[0].length-b[0].length).slice(0,30);
  // Sounds: every original video is a sound. Matches by its title, or by the account that made it.
  const sounds=await searchSounds(videos,people);
  await loadExtrasFor([...videos,...sounds.map(s=>s.src)]);
  return {key:needle,videos,people,tags,sounds};
}
async function searchSounds(videos,people){
  if(!db)return [];
  const ids=[...new Set(videos.map(v=>v.sound_id||v.id))];
  const have={};videos.forEach(v=>{have[v.id]=v;});
  try{
    const [mine,missing]=await Promise.all([
      people.length?liveVideos(()=>db.from("videos").select("*").is("sound_id",null).in("user_id",people.slice(0,10).map(p=>p.id)).order("created_at",{ascending:false}).limit(20)):{data:[]},
      ids.some(id=>!have[id])?liveVideos(()=>db.from("videos").select("*").in("id",ids.filter(id=>!have[id]))):{data:[]}
    ]);
    [...(mine.data||[]),...(missing.data||[])].forEach(v=>{have[v.id]=v;if(!ids.includes(v.id))ids.push(v.id);});
    const srcIds=ids.filter(id=>have[id]&&!blocked.has(have[id].user_id)).slice(0,40);
    if(!srcIds.length)return [];
    const {data:uses}=await liveVideos(()=>db.from("videos").select("sound_id").in("sound_id",srcIds));
    const n={};(uses||[]).forEach(u=>{n[u.sound_id]=(n[u.sound_id]||0)+1;});
    return srcIds.map(id=>({id,src:have[id],uses:1+(n[id]||0)}))
      .sort((a,b)=>b.uses-a.uses||new Date(b.src.created_at)-new Date(a.src.created_at)).slice(0,20);
  }catch{return [];}
}
function accountRowHTML(p){
  const uid=escapeHTML(p.id),me=currentUser&&p.id===currentUser.id,on=following.has(p.id);
  return `<div class="s-row" data-user="${uid}" tabindex="0" role="button">${avatarHTML(p,"lg")}
    <span class="s-main"><b>${escapeHTML(p.display_name||"@"+p.username)}</b><small>${p.display_name?"@"+escapeHTML(p.username)+(p.bio?" · ":""):""}${p.bio?escapeHTML(p.bio):""}</small></span>
    ${currentUser&&!me?`<button class="btn btn-sun ${on?"following":""}" type="button" data-action="follow" data-uid="${uid}">${followLabel(p.id)}</button>`:""}</div>`;
}
function soundRowHTML(s){
  return `<div class="s-row" data-sound="${escapeHTML(s.id)}" tabindex="0" role="button">
    <span class="s-cover"><img src="${escapeHTML(posterURL(s.src))}" alt="" loading="lazy">${icon("music")}</span>
    <span class="s-main"><b>original sound · ${escapeHTML(nameOf(s.src.user_id))}</b><small>${s.src.title?escapeHTML(s.src.title)+" · ":""}${fmt(s.uses)} video${s.uses===1?"":"s"}</small></span>${icon("chev-right")}</div>`;
}
function tagRowHTML([t,n]){
  return `<button class="trend" data-q="#${escapeHTML(t)}" data-tab="videos"><span class="hash">#</span><span class="t"><b>${escapeHTML(t)}</b><small>${fmt(n)} video${n===1?"":"s"}</small></span>${icon("chev-right")}</button>`;
}
function drawSearch(raw){
  const d=searchData,box=$("searchBody"),tabs=$("searchTabs");
  const count={videos:d.videos.length,accounts:d.people.length,sounds:d.sounds.length,tags:d.tags.length};
  tabs.hidden=false;
  tabs.innerHTML=SEARCH_TABS.map(([k,l])=>`<button class="act-chip" type="button" role="tab" data-stab="${k}" aria-selected="${k===searchTab}">${l}${k!=="top"&&count[k]?` <span class="s-n">${count[k]>=20&&k!=="videos"?count[k]+"+":count[k]}</span>`:""}</button>`).join("");
  const more=k=>count[k]>3?`<button type="button" data-stab="${k}">See all</button>`:"";
  const grid=v=>`<div class="video-grid">${v.map(tileHTML).join("")}</div>`;
  const list=(rows,fn)=>`<div class="s-list">${rows.map(fn).join("")}</div>`;
  const none=(what)=>emptyNote("search-x",`No ${what} for “${escapeHTML(raw)}”`,"Try a different word or check the spelling.");
  let html="";
  if(searchTab==="top"){
    html=(d.people.length?section("Accounts",`<div class="users">${d.people.slice(0,12).map(creatorHTML).join("")}</div>`,`<button type="button" data-stab="accounts">See all</button>`):"")
      +(d.tags.length?section("Hashtags",`<div class="trend-list">${d.tags.slice(0,3).map(tagRowHTML).join("")}</div>`,more("tags")):"")
      +(d.sounds.length?section("Sounds",list(d.sounds.slice(0,3),soundRowHTML),more("sounds")):"")
      +(d.videos.length?section("Videos",grid(d.videos)):"");
    if(!html)html=emptyNote("search-x","Nothing found","Try a different word or hashtag.");
  }
  else if(searchTab==="videos")html=d.videos.length?grid(d.videos):none("videos");
  else if(searchTab==="accounts")html=d.people.length?list(d.people,accountRowHTML):none("accounts");
  else if(searchTab==="sounds")html=d.sounds.length?list(d.sounds,soundRowHTML):none("sounds");
  else html=d.tags.length?`<div class="trend-list">${d.tags.map(tagRowHTML).join("")}</div>`:none("hashtags");
  box.innerHTML=html;
}
$("searchTabs").addEventListener("click",e=>{
  const t=e.target.closest("[data-stab]");if(!t||!searchData)return;
  searchTab=t.dataset.stab;drawSearch($("searchInput").value.trim());
});
$("searchBody").addEventListener("click",e=>{
  const f=e.target.closest("[data-action=follow]");
  if(f){e.stopPropagation();toggleFollow(f.dataset.uid);return;}
  const t=e.target.closest("[data-stab]");
  if(t){searchTab=t.dataset.stab;drawSearch($("searchInput").value.trim());$("searchTabs").scrollIntoView({block:"nearest"});return;}
  const c=e.target.closest("[data-q]");
  if(c){if(c.dataset.tab){searchTab=c.dataset.tab;searchPrefix=c.dataset.q[0];}searchFor(c.dataset.q);return;}
  const snd=e.target.closest("[data-sound]");if(snd){openSoundPanel(snd.dataset.sound);return;}
  const u=e.target.closest(".s-row[data-user]");if(u)openUserProfile(u.dataset.user);
});
$("searchBody").addEventListener("keydown",e=>{if(e.key==="Enter"&&e.target.matches(".s-row"))e.target.click();});

async function goHome(){
  const f=$("feed");
  if(f.scrollTop<10){
    const ok=await loadVideos();
    if(ok)toast("Feed refreshed");
    return;
  }
  f.scrollTo({top:0,behavior:"smooth"});
}


// ---------- Welcome screen ----------
// Four steps, four leaves: each finished step grows a leaf on the clover.
const OB_CATS=[
  ["comedy","😂","Comedy",["comedy","funny"]],["music","🎵","Music",["music","singing"]],
  ["dance","💃","Dance",["dance","dancechallenge"]],["gaming","🎮","Gaming",["gaming","gamer"]],
  ["kpop","🫶","K-pop",["kpop","kpopfyp"]],["sports","⚽","Sports",["sports","football"]],
  ["food","🍜","Food",["food","recipe"]],["beauty","💄","Beauty",["beauty","makeup"]],
  ["fashion","👗","Fashion",["fashion","ootd"]],["animals","🐶","Animals",["animals","pets"]],
  ["art","🎨","Art",["art","drawing"]],["travel","✈️","Travel",["travel","explore"]],
  ["edits","🎬","Edits",["edit","edits"]],["fitness","💪","Fitness",["fitness","gym"]],
  ["study","📚","Study",["study","studytok"]],["diy","🛠️","DIY",["diy","howto"]]
];
// Leaves fill clockwise from the top left.
function cloverSVG(filled,extra=""){
  return `<span class="clv ${extra}">${[0,1,2,3].map(i=>`<i class="${i<filled?"on":""}"></i>`).join("")}</span>`;
}
const ob={step:0,picked:new Set(),tags:new Set(),nameOK:false,nameTimer:null,suggest:null};
const OB_KEY=uid=>"4leaf_onboarded_"+uid;
function maybeOnboard(){
  if(!currentUser)return;
  const force=new URLSearchParams(location.search).has("welcome");
  const p=profiles[currentUser.id];
  let seen=false;try{seen=!!localStorage.getItem(OB_KEY(currentUser.id));}catch{}
  if(force||(!p?.onboarded_at&&!seen))openOnboarding();
}
function obFillWall(){
  if(!$("onboard").hidden&&!$("obWall").childElementCount&&allVideos.length)
    $("obWall").innerHTML=allVideos.slice(0,24).map(v=>`<img src="${escapeHTML(posterURL(v))}" alt="" loading="lazy">`).join("");
}
function openOnboarding(){
  const p=profiles[currentUser.id];
  ob.step=0;ob.picked=new Set();ob.tags=new Set();ob.suggest=null;
  const saved=new Set(p?.interests||[]);
  OB_CATS.forEach(([k,,,tags])=>{if(tags.some(t=>saved.has(t)))ob.picked.add(k);});
  saved.forEach(t=>{if(!OB_CATS.some(c=>c[3].includes(t)))ob.tags.add(t);});
  $("obWall").innerHTML="";
  $("onboard").hidden=false;
  document.body.classList.add("ob-open");
  activeVideo?.pause();
  obRender();
}
function obInterests(){
  const tags=[];
  OB_CATS.forEach(([k,,,t])=>{if(ob.picked.has(k))tags.push(...t);});
  ob.tags.forEach(t=>tags.push(t));
  return [...new Set(tags)].slice(0,20);
}
function obRender(){
  const step=ob.step,p=profiles[currentUser.id],needName=!p;
  $("onboard").dataset.step=step;
  obFillWall();
  $("obProgress").innerHTML=cloverSVG(step);
  $("obStep").textContent=step<3?`Step ${step+1} of 3`:"Done";
  $("obSkip").hidden=step===3;
  $("obBack").hidden=step===0||step===3;
  const body=$("obBody");
  if(step===0){
    body.innerHTML=`<div class="ob-hero">${cloverSVG(0)}</div>
      <h1 id="obTitle" tabindex="-1">Welcome to 4leaf</h1>
      <p class="ob-lede">Short videos, picked for you. Three quick steps grow your clover, and then your feed is ready.</p>
      ${needName?`<label class="ob-field"><span>Pick a username</span>
        <span class="ob-handle"><b>@</b><input id="obName" maxlength="20" autocomplete="username" autocapitalize="none" spellcheck="false" aria-describedby="obNameHint"></span>
        <small class="ob-hint" id="obNameHint">3–20 letters, numbers or underscores.</small></label>`:""}`;
    $("obNext").textContent=needName?"Continue":"Let's go";
    $("obNext").disabled=needName;
    if(needName){
      $("obName").addEventListener("input",obCheckName);
      const idea=suggestedUsername();
      if(idea&&!$("obName").value){$("obName").value=idea;obCheckName();}
    }
  }else if(step===1){
    const chip=([k,e,label])=>`<button class="ob-chip" type="button" data-cat="${k}" aria-pressed="${ob.picked.has(k)}"><span class="e" aria-hidden="true">${e}</span>${label}${icon("check")}</button>`;
    const popular=trendingTags(8).map(([t])=>t).filter(t=>!OB_CATS.some(c=>c[3].includes(t)));
    const extra=[...new Set([...popular,...ob.tags])];
    body.innerHTML=`<h1 id="obTitle" tabindex="-1">What are you into?</h1>
      <p class="ob-lede">Pick at least 3. Your For You feed leans toward what you choose.</p>
      <div class="ob-chips" role="group" aria-label="Interests">${OB_CATS.map(chip).join("")}</div>
      ${extra.length?`<h2 class="ob-sub">Popular on 4leaf</h2><div class="ob-chips" role="group" aria-label="Popular hashtags">${extra.map(t=>`<button class="ob-chip ob-tag" type="button" data-tag-pick="${escapeHTML(t)}" aria-pressed="${ob.tags.has(t)}">#${escapeHTML(t)}${icon("check")}</button>`).join("")}</div>`:""}`;
    obCount();
  }else if(step===2){
    body.innerHTML=`<h1 id="obTitle" tabindex="-1">Creators to follow</h1>
      <p class="ob-lede">Picked from what you're into. You can change this anytime.</p>
      <div class="ob-people" id="obPeople">${gridNote("Finding creators…")}</div>`;
    $("obNext").textContent="Continue";$("obNext").disabled=false;
    obLoadPeople();
  }else{
    const names=OB_CATS.filter(c=>ob.picked.has(c[0])).map(c=>c[2]);
    const list=names.length>2?names.slice(0,-1).join(", ")+" and "+names.at(-1):names.join(" and ");
    body.innerHTML=`<div class="ob-hero">${cloverSVG(4,"bloom")}</div>
      <h1 id="obTitle" tabindex="-1">You're all set${p?`, @${escapeHTML(p.username)}`:""}</h1>
      <p class="ob-lede">${list?`Your feed now leans toward ${escapeHTML(list)}.`:"Your feed is ready."}</p>`;
    $("obNext").textContent="Start watching";$("obNext").disabled=false;
  }
  body.classList.remove("enter");void body.offsetWidth;body.classList.add("enter");
  document.querySelector(".ob-scroll").scrollTop=0;
  setTimeout(()=>{const f=step===0&&$("obName");(f||$("obTitle"))?.focus({preventScroll:true});},60);
}
function obCount(){
  const n=ob.picked.size+ob.tags.size;
  $("obNext").disabled=n===0;
  $("obNext").textContent=n===0?"Pick at least one":n<3?`Continue · ${n} picked`:`Continue · ${n} picked`;
}
function obCheckName(){
  const el=$("obName"),hint=$("obNameHint");
  const name=el.value.trim().toLowerCase();
  if(el.value!==name)el.value=name;
  ob.nameOK=false;$("obNext").disabled=true;clearTimeout(ob.nameTimer);
  if(!/^[a-z0-9_]{3,20}$/.test(name)){hint.className="ob-hint"+(name.length>=3||/[^a-z0-9_]/.test(name)?" bad":"");hint.textContent="3–20 letters, numbers or underscores.";return;}
  hint.className="ob-hint";hint.textContent="Checking…";
  ob.nameTimer=setTimeout(async()=>{
    const {data}=await db.from("profiles").select("id").eq("username",name).maybeSingle();
    if($("obName")?.value.trim()!==name)return;
    ob.nameOK=!data;
    hint.className="ob-hint "+(data?"bad":"ok");
    hint.textContent=data?`@${name} is taken. Try another.`:`@${name} is yours.`;
    $("obNext").disabled=!!data;
  },300);
}
async function obLoadPeople(){
  const me=currentUser.id,tags=obInterests(),posts={},hits={};
  try{
    const safe=t=>t.replace(/[%,()*\\]/g,"");
    const [match,all]=await Promise.all([
      tags.length?db.from("videos").select("user_id").is("deleted_at",null).or(tags.map(t=>`title.ilike.%#${safe(t)}%`).join(",")).limit(200):{data:[]},
      db.from("videos").select("user_id").is("deleted_at",null).limit(500)
    ]);
    (all.data||[]).forEach(r=>{posts[r.user_id]=(posts[r.user_id]||0)+1;});
    (match.data||[]).forEach(r=>{hits[r.user_id]=(hits[r.user_id]||0)+1;});
  }catch{}
  // Creators who post what you picked come first, then the most active.
  const rank=u=>(hits[u]||0)*10+(posts[u]||0);
  const ids=Object.keys(posts).filter(u=>u!==me&&!blocked.has(u)).sort((a,b)=>rank(b)-rank(a)).slice(0,8);
  if(ids.length)await needProfiles(ids);
  const box=$("obPeople");if(!box)return;
  const people=ids.map(u=>profiles[u]).filter(p=>p&&!p.banned_at);
  if(!people.length){box.innerHTML=`<p class="ob-none">No suggestions yet. Once more people post, you'll find them in Discover.</p>`;return;}
  box.innerHTML=people.map(p=>{
    const on=following.has(p.id),n=posts[p.id]||0;
    return `<div class="ob-person">${avatarHTML(p,"lg")}<span class="s-main"><b>@${escapeHTML(p.username)}</b><small>${p.bio?escapeHTML(p.bio):`${fmt(n)} video${n===1?"":"s"}`}</small></span>
      <button class="btn btn-sun ${on?"following":""}" type="button" data-action="follow" data-uid="${escapeHTML(p.id)}">${followLabel(p.id)}</button></div>`;
  }).join("");
  if(people.length>1)box.insertAdjacentHTML("afterend",`<button class="ob-all" type="button" id="obFollowAll">Follow all</button>`);
}
async function obFinish(){
  const p=profiles[currentUser.id];
  try{localStorage.setItem(OB_KEY(currentUser.id),"1");}catch{}
  if(!p)return;
  const {data}=await db.from("profiles").update({interests:obInterests(),onboarded_at:new Date().toISOString()}).eq("id",currentUser.id).select().maybeSingle();
  if(data)profiles[currentUser.id]=data;
}
function closeOnboarding(){
  $("onboard").hidden=true;document.body.classList.remove("ob-open");
  if(new URLSearchParams(location.search).has("welcome"))history.replaceState(null,"",location.pathname+location.hash);
}
$("obNext").addEventListener("click",async()=>{
  const btn=$("obNext");
  if(ob.step===0&&!profiles[currentUser.id]){
    const username=$("obName").value.trim().toLowerCase();
    if(!ob.nameOK)return;
    setBusy(btn,true);
    const gName=(currentUser.user_metadata?.full_name||currentUser.user_metadata?.name||"").replace(/\s+/g," ").trim().slice(0,40)||null;
    const {data,error}=await db.from("profiles").upsert({id:currentUser.id,username,...(gName?{display_name:gName}:{})}).select().single();
    setBusy(btn,false);
    if(error){const h=$("obNameHint");h.className="ob-hint bad";h.textContent=error.code==="23505"?`@${username} was just taken. Try another.`:"Couldn't save: "+error.message;return;}
    profiles[currentUser.id]=data;renderAvatarBtn();
    applyInvite();
  }
  if(ob.step===2){setBusy(btn,true);await obFinish();setBusy(btn,false);}
  if(ob.step===3){closeOnboarding();if(feedMode==="foryou")loadVideos();return;}
  ob.step++;obRender();
});
$("obBack").addEventListener("click",()=>{if(ob.step>0){ob.step--;obRender();}});
$("obSkip").addEventListener("click",async()=>{
  try{localStorage.setItem(OB_KEY(currentUser.id),"1");}catch{}
  closeOnboarding();
  if(profiles[currentUser.id])db.from("profiles").update({onboarded_at:new Date().toISOString(),...(ob.step>1?{interests:obInterests()}:{})}).eq("id",currentUser.id).then(()=>{},()=>{});
});
$("obBody").addEventListener("click",e=>{
  const c=e.target.closest("[data-cat]");
  if(c){const k=c.dataset.cat,on=!ob.picked.has(k);on?ob.picked.add(k):ob.picked.delete(k);c.setAttribute("aria-pressed",on);if(on)buzz(6);obCount();return;}
  const t=e.target.closest("[data-tag-pick]");
  if(t){const k=t.dataset.tagPick,on=!ob.tags.has(k);on?ob.tags.add(k):ob.tags.delete(k);t.setAttribute("aria-pressed",on);if(on)buzz(6);obCount();return;}
  const f=e.target.closest("[data-action=follow]");
  if(f){toggleFollow(f.dataset.uid);return;}
  if(e.target.closest("#obFollowAll"))$("obPeople").querySelectorAll("[data-action=follow]:not(.following)").forEach(b=>toggleFollow(b.dataset.uid));
});
$("obBody").addEventListener("keydown",e=>{if(e.key==="Enter"&&e.target.id==="obName"&&!$("obNext").disabled)$("obNext").click();});


// ---------- Swipes ----------
// Touch only: a quick sideways swipe. On a video, swipe right opens the creator's profile;
// on the comments panel, swipe left closes it.
function onSwipe(el,fn){
  let x0=null,y0=0,t0=0;
  el.addEventListener("touchstart",e=>{
    if(e.touches.length!==1||e.target.closest("input,textarea,.seek,.gif-picker,#gifPicker")){x0=null;return;}
    x0=e.touches[0].clientX;y0=e.touches[0].clientY;t0=Date.now();
  },{passive:true});
  el.addEventListener("touchend",e=>{
    if(x0===null)return;
    const t=e.changedTouches[0],dx=t.clientX-x0,dy=t.clientY-y0;x0=null;
    if(Math.abs(dx)>70&&Math.abs(dx)>2*Math.abs(dy)&&Date.now()-t0<700)fn(dx>0?"right":"left");
  },{passive:true});
}
onSwipe($("feed"),dir=>{
  if(dir!=="right"||document.querySelector(".overlay.open"))return;
  const v=allVideos.find(v=>String(v.id)===String(activeId));
  if(!v)return;
  const page=document.querySelector('[data-page="profile"]');
  page.classList.remove("swipe-in");void page.offsetWidth;page.classList.add("swipe-in");
  openUserProfile(v.user_id);
});
document.querySelector('[data-page="profile"]').addEventListener("animationend",e=>e.currentTarget.classList.remove("swipe-in"));
onSwipe($("commentsModal").querySelector(".dialog"),dir=>{
  if(dir!=="left")return;
  const d=$("commentsModal").querySelector(".dialog");
  d.style.transition="transform .18s,opacity .18s";d.style.transform="translateX(-48px)";d.style.opacity="0";
  setTimeout(()=>{closeModal("commentsModal");d.style.transition=d.style.transform=d.style.opacity="";},180);
});

// ---------- Keyboard ----------
const MODAL_IDS=["authModal","resetModal","detailsModal","commentsModal","soundModal","reportModal","manageModal","avatarCropModal","shareModal"];
document.addEventListener("keydown",e=>{
  const typing=/INPUT|TEXTAREA/.test(document.activeElement?.tagName);
  if(e.key==="Escape"){
    MODAL_IDS.forEach(closeModal);
    return;
  }
  // Keep Tab focus inside the open dialog
  if(e.key==="Tab"){
    const open=document.querySelector(".overlay.open .dialog");
    if(open){
      const items=[...open.querySelectorAll("button:not([disabled]),input:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex='-1'])")].filter(el=>el.offsetParent!==null||el===document.activeElement);
      if(!items.length){e.preventDefault();return;}
      const first=items[0],last=items[items.length-1];
      if(e.shiftKey&&(document.activeElement===first||document.activeElement===open)){e.preventDefault();last.focus();}
      else if(!e.shiftKey&&document.activeElement===last){e.preventDefault();first.focus();}
      else if(!open.contains(document.activeElement)){e.preventDefault();first.focus();}
    }
    return;
  }
  if(typing||document.querySelector(".overlay.open"))return;
  if(e.key==="/"){e.preventDefault();openSearch();return;}
  if(document.body.dataset.page!=="feed")return;
  switch(e.key){
    case " ": e.preventDefault(); togglePlayPause(); break;
    case "ArrowDown": case "j": e.preventDefault(); pageFeed(1); break;
    case "ArrowUp": case "k": e.preventDefault(); pageFeed(-1); break;
    case "ArrowRight": e.preventDefault(); seekBy(5); break;
    case "ArrowLeft": e.preventDefault(); seekBy(-5); break;
    case "l": case "L": if(activeId)toggleLike(activeId); break;
    case "s": case "S": if(activeId)toggleSave(activeId); break;
    case "m": case "M": toggleSound(); break;
    case "f": case "F": toggleFullscreen(); break;
  }
});

function togglePlayPause(){
  if(!activeVideo)return;
  const section=activeVideo.closest(".short");
  if(activeVideo.paused){activeVideo.play().catch(()=>{});section.classList.remove("paused");}
  else{activeVideo.pause();section.classList.add("paused");}
}
function seekBy(sec){
  if(!activeVideo||!activeVideo.duration)return;
  activeVideo.currentTime=Math.min(activeVideo.duration,Math.max(0,activeVideo.currentTime+sec));
}
function toggleFullscreen(){
  const el=activeVideo?.closest(".player")||document.documentElement;
  if(!document.fullscreenElement){el.requestFullscreen?.().catch(()=>{});}
  else{document.exitFullscreen?.();}
}

// ---------- Visibility & connectivity ----------
document.addEventListener("visibilitychange",()=>{
  if(document.hidden){
    flushWatch();
    if(activeVideo)activeVideo.pause();
  }else if(activeVideo){
    const section=activeVideo.closest(".short");
    if(section&&!section.classList.contains("paused")&&document.body.dataset.page==="feed")startActiveVideo(activeVideo,section);
  }
});
window.addEventListener("offline",()=>toast("You're offline"));
window.addEventListener("online",()=>toast("Back online"));

// ---------- Deep link ----------
function openSharedShort(){
  const id=new URLSearchParams(location.search).get("short");
  if(!id)return;
  const index=allVideos.findIndex(v=>String(v.id)===id);
  if(index<0){jumpToVideo(id);return;}
  const target=document.querySelectorAll(".short")[index];
  if(!target)return;
  const v=target.querySelector("video");
  if(v){v.preload="auto";try{v.load()}catch{}}
  requestAnimationFrame(()=>target.scrollIntoView());
}


// ---------- Install as an app ----------
// Chrome/Edge/Android hand us an install prompt; Safari (iPhone/iPad/Mac) needs the Share → Add to Home Screen steps.
const INSTALL_KEY="4leaf_install_later";
let installEvent=null;
const isInstalled=()=>matchMedia("(display-mode: standalone)").matches||navigator.standalone===true;
const isAppleTouch=()=>/iPad|iPhone|iPod/.test(navigator.userAgent)||(/Macintosh/.test(navigator.userAgent)&&navigator.maxTouchPoints>1);
const canInstall=()=>!isInstalled()&&(!!installEvent||isAppleTouch());
addEventListener("beforeinstallprompt",e=>{e.preventDefault();installEvent=e;$("installSection").hidden=!canInstall();});
addEventListener("appinstalled",()=>{installEvent=null;$("installCard").hidden=true;$("installSection").hidden=true;toast("4leaf is on your home screen");});
function showInstall(force){
  if(!canInstall())return;
  if(!force){
    let later=0;try{later=Number(localStorage.getItem(INSTALL_KEY))||0;}catch{}
    if(Date.now()-later<14*864e5||document.querySelector(".overlay.open")||!$("onboard").hidden)return;
  }
  const apple=!installEvent;
  $("installLede").textContent=apple?"Opens full screen like an app, one tap away. Two quick steps:":"Opens full screen like an app, one tap away. No app store needed.";
  $("installSteps").hidden=!apple;
  $("installGo").hidden=apple;
  $("installLater").textContent=apple?"Got it":"Not now";
  $("installCard").hidden=false;
}
$("installLater").addEventListener("click",()=>{$("installCard").hidden=true;try{localStorage.setItem(INSTALL_KEY,String(Date.now()));}catch{}});
$("installGo").addEventListener("click",async()=>{
  if(!installEvent)return;
  installEvent.prompt();
  const {outcome}=await installEvent.userChoice.catch(()=>({}));
  installEvent=null;$("installCard").hidden=true;
  if(outcome!=="accepted")try{localStorage.setItem(INSTALL_KEY,String(Date.now()));}catch{}
});
$("installSection").hidden=!canInstall();
// Offer it once someone has been watching for a bit.
setTimeout(()=>showInstall(false),45000);


// ---------- Phone notifications ----------
// The service worker shows pushes sent by the push-send edge function. iPhone/iPad only allow this
// from the home-screen app, and the permission prompt must come from a tap.
const VAPID_PUBLIC="BCkbRLVqdsoL3xgTIjWuXPfZA7hhWqFP9IrTFwqfK61ujG2srqacd3vzFyuz59jbmcGlIMcC7O7TP2mQls_dyVg";
const PUSH_KEY="4leaf_push_later";
let swReg=null;
const pushSupported=()=>"serviceWorker" in navigator&&"PushManager" in window&&"Notification" in window;
const b64u=s=>Uint8Array.from(atob((s+"=".repeat((4-s.length%4)%4)).replace(/-/g,"+").replace(/_/g,"/")),c=>c.charCodeAt(0));
async function currentSub(){try{return swReg?await swReg.pushManager.getSubscription():null;}catch{return null;}}
async function savePushSub(sub){
  const j=sub.toJSON();
  const {error}=await db.rpc("save_push_subscription",{p_endpoint:j.endpoint,p_p256dh:j.keys.p256dh,p_auth:j.keys.auth});
  if(error)throw error;
}
async function enablePush(){
  if(!currentUser){openAuth();return;}
  const perm=await Notification.requestPermission();
  if(perm==="granted"){
    const reg=swReg||await navigator.serviceWorker.ready;
    const sub=(await reg.pushManager.getSubscription())||await reg.pushManager.subscribe({userVisibleOnly:true,applicationServerKey:b64u(VAPID_PUBLIC)});
    await savePushSub(sub);
    toast("Notifications are on");
  }
  $("pushCard").hidden=true;
  renderPush();
}
async function disablePush(){
  const sub=await currentSub();
  if(sub){try{await db.rpc("remove_push_subscription",{p_endpoint:sub.endpoint});}catch{}await sub.unsubscribe().catch(()=>{});}
  toast("Notifications are off");renderPush();
}
// Re-link this device to whoever is signed in now (covers switching accounts on one device).
async function syncPush(){
  if(!currentUser||!pushSupported()||Notification.permission!=="granted")return;
  const sub=await currentSub();if(sub)savePushSub(sub).catch(()=>{});
}
async function renderPush(){
  const note=$("pushNote"),btn=$("pushBtn");
  btn.hidden=true;
  if(!pushSupported()){note.textContent=isAppleTouch()&&!isInstalled()?"On iPhone and iPad, add 4leaf to your home screen first, then turn notifications on from the app.":"This browser can't show notifications.";return;}
  if(Notification.permission==="denied"){note.textContent="Notifications are blocked for 4leaf. You can allow them again in your device's settings.";return;}
  const on=Notification.permission==="granted"&&!!(await currentSub());
  note.textContent=on?"On for this device: likes, comments, follows, mentions and DMs.":"Get notified about likes, comments, follows, mentions and DMs, even when 4leaf is closed.";
  btn.innerHTML=on?`${icon("bell")}Turn off on this device`:`${icon("bell")}Turn on notifications`;
  btn.dataset.on=on?"1":"";btn.hidden=false;
}
$("pushBtn").addEventListener("click",async()=>{
  const b=$("pushBtn");setBusy(b,true);
  try{b.dataset.on?await disablePush():await enablePush();}
  catch(e){toast("Couldn't change notifications. "+(e.message||""));}
  finally{setBusy(b,false);}
});
$("pushGo").addEventListener("click",async()=>{const b=$("pushGo");setBusy(b,true);try{await enablePush();}catch(e){toast("Couldn't turn on notifications. "+(e.message||""));}finally{setBusy(b,false);}});
$("pushLater").addEventListener("click",()=>{$("pushCard").hidden=true;try{localStorage.setItem(PUSH_KEY,String(Date.now()));}catch{}});
// In the installed app, offer notifications once (then every 2 weeks if dismissed).
function offerPush(){
  if(!currentUser||!pushSupported()||Notification.permission!=="default"||!isInstalled())return;
  let later=0;try{later=Number(localStorage.getItem(PUSH_KEY))||0;}catch{}
  if(Date.now()-later<14*864e5||!$("installCard").hidden||!$("onboard").hidden||document.querySelector(".overlay.open"))return;
  $("pushCard").hidden=false;
}
if("serviceWorker" in navigator){
  navigator.serviceWorker.register("sw.js").then(r=>{swReg=r;syncPush();}).catch(()=>{});
  // A tapped notification asks the open app to show the right screen.
  navigator.serviceWorker.addEventListener("message",e=>{if(typeof e.data?.open==="string")location.hash=e.data.open||"#/";});
}
setTimeout(offerPush,20000);


// ---------- Auto scroll ----------
let autoScroll=false;
try{autoScroll=localStorage.getItem("4leaf_autoscroll")==="1";localStorage.removeItem("4leaf_cc");}catch{}
function syncPlaybackUI(){$("optAuto").setAttribute("aria-checked",String(autoScroll));}
function toggleAutoScroll(){
  autoScroll=!autoScroll;
  try{localStorage.setItem("4leaf_autoscroll",autoScroll?"1":"0");}catch{}
  if(activeVideo)activeVideo.loop=!autoScroll;
  syncPlaybackUI();toast(autoScroll?"Auto scroll on":"Auto scroll off");
}
// With auto scroll on, the active video doesn't loop; when it ends, move to the next one (or replay the last).
$("feed").addEventListener("ended",e=>{
  if(e.target!==activeVideo||!autoScroll)return;
  const f=$("feed");
  if(f.scrollTop+f.clientHeight>=f.scrollHeight-4){e.target.currentTime=0;e.target.play().catch(()=>{});}
  else pageFeed(1);
},true);
syncPlaybackUI();

// ---------- Boot ----------
setAuthMode(false);
watchVideos();
// Fetch the first page of For You (and its counts) while the signed-in user's data loads; loadVideos picks it up.
firstPage=db&&feedMode==="foryou"?fetchVideosPage(0,PAGE_SIZE).then(async r=>{if(!r.error)await loadExtrasFor(r.data||[]).catch(()=>{});return r;}):null;
updateAccount().then(()=>{route();return loadVideos();}).then(()=>{openSharedShort();handleInviteLink();});
