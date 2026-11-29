const SHELL="ns-shell-v30";
self.addEventListener("install",e=>{self.skipWaiting()});
self.addEventListener("activate",e=>{e.waitUntil(caches.keys().then(k=>Promise.all(k.filter(x=>x!==SHELL).map(x=>caches.delete(x)))).then(()=>self.clients.claim()))});
self.addEventListener("fetch",e=>{
  const r=e.request;if(r.method!=="GET")return;const u=new URL(r.url);if(u.origin!==location.origin||u.pathname.startsWith("/api/"))return;
  if(r.mode==="navigate"){if(u.pathname.startsWith("/c/"))return;e.respondWith(fetch(r).then(res=>{if(u.pathname==="/"){const c=res.clone();caches.open(SHELL).then(x=>x.put("/",c))}return res}).catch(()=>caches.match("/").then(m=>m||new Response("لا يوجد اتصال بالإنترنت",{status:503,headers:{"Content-Type":"text/plain; charset=utf-8"}}))))}
});
self.addEventListener("push",e=>{let d={};try{d=e.data.json()}catch{}e.waitUntil(self.registration.showNotification(d.title||"نشتري سوا",{body:d.body||"",icon:"/icon-192.png",badge:"/icon-192.png",dir:"rtl",lang:"ar",data:d.data||{}}))});
self.addEventListener("notificationclick",e=>{e.notification.close();e.waitUntil(self.clients.matchAll({type:"window",includeUncontrolled:true}).then(l=>{for(const c of l){if("focus"in c)return c.focus()}return self.clients.openWindow("/")}))});
