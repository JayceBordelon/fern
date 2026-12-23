import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {test} from "node:test";
import {setImmediate as turn} from "node:timers/promises";
import {imageType,initImages} from "../ui/images.js";

const limit=3.75*1024*1024;
const word=n=>String.fromCharCode(n>>>8,n&255);
const size=n=>word(n>>>16)+word(n);
const pngSize=(w,h)=>"\x89PNG\r\n\x1a\n"+size(13)+"IHDR"+size(w)+size(h);
const jpegSize=(w,h)=>"\xff\xd8\xff\xe0"+word(4)+"JF\xff\xc0"+word(11)+"\x08"+word(h)+word(w);
const box=(name,data)=>size(8+data.length)+name+data;
const ispe=(w,h)=>box("ispe",size(0)+size(w)+size(h));
const heic=(w,h)=>box("ftyp","heic"+size(0))+box("meta",size(0)+box("iprp",box("ipco",ispe(512,512)+ispe(w,h))));
const samples={"image/png":pngSize(1000,1000),"image/jpeg":jpegSize(1000,1000),
  "image/gif":"GIF89a\x01\0\x01\0","image/webp":"RIFF\x1a\0\0\0WEBPVP8L"+size(8)+"\x2f"+size(0),
  "image/heic":heic(4000,3000)};
const png=samples["image/png"];
const bytes=text=>Uint8Array.from(Buffer.from(text,"latin1"));
const file=(name,type="image/png",content=samples[type])=>new File([bytes(content)],name,{type});
const url=(type,content=samples[type])=>"data:"+type+";base64,"+Buffer.from(content,"latin1").toString("base64");

class Element extends EventTarget {
  children=[];
  constructor(localName){super();this.localName=localName;}
  append(...nodes){for(const node of nodes){node.parent=this;this.children.push(node);}}
  prepend(node){node.parent=this;this.children.unshift(node);}
  replaceChildren(){this.children=[];}
  remove(){this.parent.children.splice(this.parent.children.indexOf(this),1);}
  setAttribute(name,value){this[name]=value;}
  focus(){document.activeElement=this;}
  near(step){const row=this.parent.children;return row[row.indexOf(this)+step]??null;}
  get nextElementSibling(){return this.near(1);}
  get previousElementSibling(){return this.near(-1);}
  get lastElementChild(){return this.children.at(-1)??null;}
}
// Words after the signature stand in for the ways a real image can fail.
class Picture extends Element {
  set src(value){
    this.url=value;
    this.content=Buffer.from(value.split(",")[1],"base64").toString("latin1");
    this.naturalWidth=this.content.includes("wide")?10000:1000;
    this.naturalHeight=this.content.includes("tall")?10000:1000;
    queueMicrotask(()=>this.content.includes("broken")?this.onerror(new Event("error")):this.onload?.());
  }
  async decode(){
    this.decoded=true;
    if(this.content.includes("torn"))throw new Error("Decoding error.");
  }
}

function setup(){
  const pictures=[];
  globalThis.document=Object.assign(new EventTarget(),{
    createElement(tag){
      if(tag!=="img")return new Element(tag);
      pictures.push(new Picture(tag));
      return pictures.at(-1);
    },
    createElementNS:(namespaceURI,tag)=>Object.assign(new Element(tag),{namespaceURI})
  });
  const mount=new Element("div"), chat=new Element("div");
  const field=Object.assign(new Element("textarea"),{readOnly:false,offsetParent:chat,form:new Element("form")});
  const page={field,chat,pictures,changes:0};
  page.images=initImages(mount,chat,field,()=>{
    page.changes++;
    page.seen=[page.images.busy(),page.images.values().length];
  });
  [page.list,page.note,page.picker]=mount.children;
  page.veil=chat.children[0];
  page.names=()=>page.list.children.map(tile=>tile.children[0].alt);
  page.choose=(...files)=>{page.picker.files=files;page.picker.onchange();};
  page.settle=async()=>{
    const deadline=performance.now()+3000;
    while(page.images.busy()){
      assert.ok(performance.now()<deadline,"an image never finished loading");
      await turn();
    }
  };
  return page;
}
// Dispatch on an element inside the target, then let the event reach the document.
function fire(target,type,props,inside=target){
  const event=Object.assign(new Event(type,{cancelable:true}),props);
  Object.defineProperty(event,"target",{value:inside});
  target.dispatchEvent(event);
  if(target!==document)document.dispatchEvent(event);
  return event;
}
const drag=(...files)=>({dataTransfer:{types:["Files"],files}});

test("The first bytes decide whether a file is an image",()=>{
  for(const [type,content] of Object.entries(samples))assert.equal(imageType(bytes(content)),type);
  assert.equal(imageType(bytes("GIF87a")),"image/gif");
  for(const other of ["","\x89PNG"," "+png,"\xff\xd8","GIF88a","RIFF\x1a\0\0\0WAVE",
    "<svg onload='x'>","<!doctype html>","%PDF-1.7","BM\0\0"])
    assert.equal(imageType(bytes(other)),undefined,JSON.stringify(other));
});

test("Chosen images keep their order and exact bytes, and a wrong extension is corrected",async()=>{
  const page=setup(), {images,list,picker,field,settle}=page;
  let opened=0;
  picker.click=()=>opened++;
  images.browse();
  assert.equal(opened,1);
  assert.equal(picker.accept,"image/png,image/jpeg,image/gif,image/webp,image/heic,image/heif");
  // Longer than one encoding step, with every byte value.
  const long=png+String.fromCharCode(...Array.from({length:20001},(_,i)=>i*7%256));
  picker.value="chosen";
  page.choose(file("a.png","image/png",long),file("b.jpg","image/jpeg",samples["image/webp"]),file("c.gif","image/gif"));
  assert.equal(picker.value,"","the same file can be chosen again");
  assert.equal(document.activeElement,field);
  assert.deepEqual([page.seen,list.children.length],[[true,0],3]);
  await settle();
  assert.deepEqual(page.seen,[false,3]);
  const expected=[url("image/png",long),url("image/webp"),url("image/gif")];
  assert.deepEqual(images.values(),expected);
  assert.deepEqual(list.children.map(tile=>tile.children[0].url),expected);
  assert.deepEqual(page.names(),["a.png","b.jpg","c.gif"]);
  for(const {children:[image,button]} of list.children){
    assert.equal(image.draggable,false);
    assert.equal(button["aria-label"],"Remove "+image.alt);
    assert.equal(button.type,"button");
  }
});

test("A copied picture attaches while text, documents and pictures of text paste as usual",async()=>{
  const page=setup(), {images,field,note,settle}=page;
  const paste=(text,...files)=>fire(field,"paste",
    {clipboardData:{files,getData:type=>type==="text/plain"?text:""}}).defaultPrevented;
  assert.equal(paste("words"),false);
  assert.equal(paste("1\t2",file("cells.png")),false);
  assert.equal(paste("",file("notes.pdf","application/pdf","%PDF")),false);
  assert.equal(page.changes,0);
  assert.equal(paste("",file("image.png")),true);
  await settle();
  assert.deepEqual(images.values(),[url("image/png")]);
  assert.equal(paste("",file("photo.heic","image/heic","ftypheic")),true);
  await settle();
  assert.match(note.textContent,/HEIC.*Export it as JPEG or PNG/);
});

test("Files drop anywhere over the chat and never open in place of the app",async()=>{
  const {images,chat,field,veil,settle}=setup();
  const inner={}, other={};
  assert.equal(veil.hidden,true);
  fire(chat,"dragenter",drag(),inner);
  assert.equal(veil.hidden,false);
  const over=fire(chat,"dragover",drag(),inner);
  assert.deepEqual([over.defaultPrevented,over.dataTransfer.dropEffect],[true,"copy"]);
  fire(chat,"dragenter",drag(),other);
  fire(chat,"dragleave",drag(),inner);
  assert.equal(veil.hidden,false,"moving inside the chat");
  fire(chat,"dragleave",drag(),other);
  assert.equal(veil.hidden,true,"leaving the chat");
  fire(chat,"dragover",drag(),inner);
  assert.equal(fire(chat,"drop",drag(file("a.png"),file("b.gif","image/gif")),inner).defaultPrevented,true);
  assert.equal(veil.hidden,true);
  assert.equal(document.activeElement,field);
  await settle();
  assert.deepEqual(images.values(),[url("image/png"),url("image/gif")]);

  // A client's terminal hides the composer. Outside the chat nothing can take a file.
  field.offsetParent=null;
  fire(chat,"dragenter",drag());
  assert.equal(veil.hidden,true);
  for(const target of [chat,document])for(const type of ["dragover","drop"]){
    const event=fire(target,type,drag(file("c.png")));
    assert.deepEqual([event.defaultPrevented,event.dataTransfer.dropEffect],[true,"none"]);
  }
  field.offsetParent=chat;
  for(const type of ["dragenter","dragover","drop"]){
    const text={dataTransfer:{types:["text/plain"],files:[]}};
    assert.equal(fire(chat,type,text).defaultPrevented,false,"dragged text is left alone");
  }
  assert.equal(images.values().length,2);
});

test("Type and count are checked before reading and a file exactly at the limit stays intact",async()=>{
  const {images,note,choose,settle}=setup();
  const unread=(name,type="image/png",size=8)=>({name,type,size,arrayBuffer(){assert.fail("read "+name);}});
  choose(unread("notes.pdf","application/pdf"),unread("logo.svg","image/svg+xml"),unread("folder",""));
  assert.equal(note.textContent,"notes.pdf is not a PNG, JPEG, GIF, WebP or HEIC image. 2 more skipped.");
  choose(file("full.png","image/png",png.padEnd(limit,"x")));
  assert.equal(note.textContent,"");
  await settle();
  assert.equal(images.values()[0].split(",")[1].length,5*1024*1024,"the most Claude accepts");
  // Images still loading count towards the limit.
  choose(file("2.png"),file("3.png"));
  choose(file("4.png"),file("5.png"),unread("6.png"));
  assert.equal(note.textContent,"6.png is over the limit of 5 images.");
  await settle();
  assert.equal(images.values().length,5);
});

test("Content that is not a sound image is refused before it can stall the conversation",async()=>{
  const page=setup(), {images,list,note,pictures,choose,settle}=page;
  for(const [name,content,problem] of [
    ["page.png","<!doctype html>","is not a PNG, JPEG, GIF, WebP or HEIC image"],
    ["empty.png","","is not a PNG, JPEG, GIF, WebP or HEIC image"],
    ["broken.png",png+"broken","could not be opened"],
    ["torn.png",png+"torn","could not be opened"]
  ]){
    choose(file(name,"image/png",content));
    await settle();
    assert.equal(note.textContent,name+" "+problem+".");
    assert.deepEqual(page.seen,[false,0]);
  }
  const gone={name:"gone.png",type:"image/png",size:8,arrayBuffer:async()=>{throw new Error("NotReadableError");}};
  choose(gone);
  await settle();
  assert.equal(note.textContent,"gone.png could not be opened.");
  assert.deepEqual([images.values(),list.children],[[],[]]);
  assert.deepEqual(pictures.filter(p=>p.decoded).map(p=>p.alt),["torn.png"]);
});

function canvasPage(oversize=0){
  const page=setup(), create=document.createElement;
  page.draws=[];page.closed=0;
  page.decodes=[];
  globalThis.createImageBitmap=async(file,options)=>{
    page.decodes.push([file.name,options]);
    const [width,height]=file.name==="wide.png"?[7000,700]:file.name==="tall.png"?[700,7000]:[4000,3000];
    return {width,height,close(){page.closed++;}};
  };
  document.createElement=tag=>tag!=="canvas"?create(tag):{
    getContext(){return {drawImage(source,x,y,w,h){page.draws.push([w,h]);}};},
    toDataURL(type){return oversize-- > 0?url(type).padEnd(5*1024*1024+100,"A"):url(type);}
  };
  return page;
}

test("Large images shrink proportionally until their encoded body fits and preview the sent data",async()=>{
  const page=canvasPage(1), {images,choose,settle,list}=page;
  choose(file("large.jpg","image/jpeg",samples["image/jpeg"].padEnd(limit+1,"x")));
  assert.ok(images.busy());
  await settle();
  assert.deepEqual(page.draws,[[1568,1176],[1176,882]]);
  assert.deepEqual(page.decodes,[["large.jpg",{imageOrientation:"from-image"}]]);
  assert.equal(page.closed,1);
  assert.deepEqual(images.values(),[url("image/jpeg")]);
  assert.equal(list.children[0].children[0].url,images.values()[0]);
  const sent=images.values();
  images.clear();images.restore(sent);
  assert.deepEqual(images.values(),sent);
});

test("Even small files with long edges are resized in either orientation",async()=>{
  const page=canvasPage();
  page.choose(file("wide.png","image/png",pngSize(7000,700)),file("tall.png","image/png",pngSize(700,7000)));
  await page.settle();
  assert.deepEqual(page.draws,[[1568,157],[157,1568]]);
  assert.deepEqual(page.images.values(),[url("image/png"),url("image/png")]);
});

test("Oversized dimensions are refused before creating an image or bitmap",async()=>{
  const page=canvasPage();
  for(const [type,content] of [
    ["image/png",pngSize(8001,2)],["image/png",pngSize(5000,5000).padEnd(limit+1,"x")],
    ["image/jpeg",jpegSize(2,9000)],["image/gif","GIF87a\xff\xff\x01\0"],
    ["image/webp",samples["image/webp"].slice(0,21)+"\xff\x3f\0\0"],
    ["image/webp","RIFFxxxxWEBPVP8X"+size(10)+size(0)+"\0\0\0\xff\xff\0"],
    ["image/webp","RIFFxxxxWEBPVP8 "+size(10)+"xxxxxx\xff\x3f\x01\0"],
    ["image/heic",heic(8001,1)]
  ]){
    page.choose(file("huge",type,content));
    await page.settle();
    assert.match(page.note.textContent,/8,000 pixels.*24 megapixels/,type);
  }
  page.choose(file("short.png","image/png",png.slice(0,19)));
  await page.settle();
  assert.match(page.note.textContent,/dimensions/);
  assert.deepEqual([page.decodes,page.pictures,page.images.values()],[[],[],[]]);
});

test("HEIC is converted to JPEG or reports a clear decoder error",async()=>{
  const page=canvasPage();
  page.choose(file("photo.heic","image/heic"));
  await page.settle();
  assert.deepEqual(page.decodes,[["photo.heic",{imageOrientation:"from-image"}]]);
  assert.deepEqual(page.images.values(),[url("image/jpeg")]);
  globalThis.createImageBitmap=async()=>{throw new Error("Unsupported format");};
  page.choose(file("another.heic","image/heic"));
  await page.settle();
  assert.match(page.note.textContent,/HEIC.*Export it as JPEG or PNG/);
  assert.equal(page.images.values().length,1);
});

test("An encoder that cannot fit the cap releases the bitmap and unblocks the composer",async()=>{
  const page=canvasPage(Infinity);
  page.choose(file("large.png","image/png",png.padEnd(limit+1,"x")));
  await page.settle();
  assert.equal(page.closed,1);
  assert.match(page.note.textContent,/large.png.*5 MiB.*after resizing/);
  assert.deepEqual(page.seen,[false,0]);
});

test("Removing an image moves focus along and drops only that image",async()=>{
  const page=setup(), {images,list,field,note,choose,settle}=page;
  choose(file("a.png"),file("b.gif","image/gif"),file("c.jpg","image/jpeg"),file("d.txt","text/plain"," "));
  await settle();
  assert.notEqual(note.textContent,"");
  const buttons=list.children.map(tile=>tile.lastElementChild);
  buttons[1].onclick();
  assert.deepEqual(page.seen,[false,2]);
  assert.deepEqual(images.values(),[url("image/png"),url("image/jpeg")]);
  assert.equal(document.activeElement,buttons[2]);
  assert.equal(note.textContent,"");
  buttons[2].onclick();
  assert.equal(document.activeElement,buttons[0]);
  buttons[0].onclick();
  assert.equal(document.activeElement,field);
  assert.deepEqual([images.values(),list.children],[[],[]]);
});

test("An image removed or cleared while it loads never joins a later message",async()=>{
  const page=setup(), {images,list,choose,settle}=page;
  const slow=name=>{
    const {promise,resolve}=Promise.withResolvers();
    return {name,type:"image/png",size:8,arrayBuffer:()=>promise,finish:()=>resolve(bytes(png).buffer)};
  };
  const [a,b]=[slow("a.png"),slow("b.png")];
  choose(a,b);
  list.children[0].lastElementChild.onclick();
  a.finish();
  await turn();
  assert.deepEqual([images.busy(),images.values(),list.children.length],[true,[],1]);
  images.clear();
  assert.equal(images.busy(),false,"a stuck file cannot hold up the next chat");
  choose(file("next.gif","image/gif"));
  await settle();
  b.finish();
  await turn();
  assert.deepEqual(images.values(),[url("image/gif")]);
  assert.deepEqual(page.names(),["next.gif"]);
});

test("Images hold still while a message is being sent, then clear for the next one",async()=>{
  const page=setup(), {images,list,field,note,choose,settle}=page;
  choose(file("sent.png"));
  await settle();
  const {changes}=page;
  field.readOnly=true;
  choose(file("late.gif","image/gif"));
  list.children[0].lastElementChild.onclick();
  assert.deepEqual([page.names(),images.busy()],[["sent.png"],false]);
  assert.match(note.textContent,/cannot change while a message is being sent/);
  images.clear();
  assert.deepEqual([images.values(),list.children,note.textContent],[[],[],""]);
  assert.equal(page.changes,changes);
});

test("A problem leaves with the next message and keeps the attached images",async()=>{
  const {images,field,note,choose,settle}=setup();
  choose(file("a.png"),file("b.txt","text/plain"," "));
  await settle();
  assert.equal(note.textContent,"b.txt is not a PNG, JPEG, GIF, WebP or HEIC image.");
  field.form.dispatchEvent(new Event("submit"));
  assert.equal(note.textContent,"");
  assert.deepEqual(images.values(),[url("image/png")]);
});

test("Images never reach a log, storage or the network",async t=>{
  const used=[];
  for(const name of ["debug","error","info","log","trace","warn"])t.mock.method(console,name,()=>used.push(name));
  for(const name of ["localStorage","sessionStorage","indexedDB","caches","fetch","XMLHttpRequest"]){
    const original=Object.getOwnPropertyDescriptor(globalThis,name);
    Object.defineProperty(globalThis,name,{configurable:true,get(){used.push(name);}});
    t.after(()=>original?Object.defineProperty(globalThis,name,original):delete globalThis[name]);
  }
  const {images,choose,settle}=setup();
  choose(file("a.png"),file("torn.png","image/png",png+"torn"),file("b.txt","text/plain"," "));
  await settle();
  assert.equal(images.values().length,1);
  images.clear();
  assert.deepEqual(used,[]);
});

test("The tray uses only palette colors",()=>{
  const css=readFileSync(new URL("../ui/images.css",import.meta.url),"utf8");
  const {tones,desktop}=JSON.parse(readFileSync(new URL("../../cli/assets/palette.json",import.meta.url)));
  const names=[...css.matchAll(/var\(--([\w-]+)/g)].map(match=>match[1]);
  assert.ok(names.length);
  for(const name of names)assert.ok(name==="edge"||tones[name]||desktop.colors[name],name);
  assert.doesNotMatch(css,/#[\da-f]{3,8}\b|\b(?:rgb|hsl)a?\(/i);
});

test("The window leaves drops to the page and shows images only from the app or memory",()=>{
  const {app}=JSON.parse(readFileSync(new URL("../src-tauri/tauri.conf.json",import.meta.url)));
  assert.equal(app.windows[0].dragDropEnabled,false);
  const rules=app.security.csp.split(";").map(rule=>rule.trim());
  assert.deepEqual(rules.filter(rule=>rule.startsWith("img-src")),["img-src 'self' data:"]);
});
