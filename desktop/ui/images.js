import {toolIcon} from "./tool-icons.js";

const types=["image/png","image/jpeg","image/gif","image/webp"];
const maxImages=5;
// Claude refuses an image above 5 MiB of base64 or 8,000 pixels on a side.
const maxBytes=3.75*1024*1024, maxSide=8000;
const unsupported="is not a PNG, JPEG, GIF or WebP image";

const el=(tag,props)=>Object.assign(document.createElement(tag),props);
const hasFiles=event=>!!event.dataTransfer?.types.includes("Files");

// A file name and its reported type can both be wrong. The content decides.
export function imageType(bytes){
  const head=String.fromCharCode(...bytes.subarray(0,12));
  if(head.startsWith("\x89PNG\r\n\x1a\n"))return "image/png";
  if(head.startsWith("\xff\xd8\xff"))return "image/jpeg";
  if(/^GIF8[79]a/.test(head))return "image/gif";
  if(/^RIFF[^]{4}WEBP/.test(head))return "image/webp";
}

// Resolve to a preview and its data URL, or to the reason to skip the file.
async function open(file){
  const bytes=new Uint8Array(await file.arrayBuffer());
  const type=imageType(bytes);
  if(!type)return {problem:unsupported};
  let binary="";
  for(let i=0;i<bytes.length;i+=8192)binary+=String.fromCharCode(...bytes.subarray(i,i+8192));
  const url="data:"+type+";base64,"+btoa(binary);
  const image=el("img",{alt:file.name,title:file.name,draggable:false});
  await new Promise((resolve,reject)=>Object.assign(image,{onload:resolve,onerror:reject,src:url}));
  // Loading reads the dimensions. Check them first, since a tiny file can decode to gigabytes.
  if(Math.max(image.naturalWidth,image.naturalHeight)>maxSide)return {problem:"is over 8,000 pixels on a side"};
  await image.decode();
  return {image,url};
}

// Attach images with the button, a paste or a drop. They stay in memory until they
// are removed or cleared. onChange follows the user and each load, but not clear().
export function initImages(mount,dropZone,textarea,onChange){
  const images=new Map(); // Each tile and its data URL, or null while it loads.
  let problems=[], over;
  const list=el("ul",{className:"image-list"});
  list.setAttribute("aria-label","Attached images");
  const note=el("p",{className:"image-note"});
  note.setAttribute("role","alert");
  const picker=el("input",{type:"file",accept:types.join(),multiple:true,hidden:true});
  const browse=el("button",{type:"button",className:"icon image-browse",title:"Attach images"});
  browse.setAttribute("aria-label","Attach images");
  browse.append(toolIcon("imageView"));
  const veil=el("div",{className:"image-veil",textContent:"Drop images to attach",hidden:true});
  mount.append(list,note,browse,picker);
  dropZone.append(veil);

  function reset(){
    problems=[];note.textContent="";
  }
  function report(file,problem){
    problems.push(file.name+" "+problem+".");
    const more=problems.length-1;
    note.textContent=problems[0]+(more?" "+more+" more skipped.":"");
  }
  // The page locks the composer until the client has the message and its images.
  function locked(){
    if(textarea.readOnly)note.textContent="Images cannot change while a message is being sent.";
    return textarea.readOnly;
  }
  function add(files){
    if(locked())return;
    reset();
    for(const file of files){
      const problem=!types.includes(file.type)?unsupported:file.size>maxBytes?"is over 3.75 MB":
        images.size>=maxImages?"is over the limit of "+maxImages+" images":"";
      if(problem)report(file,problem);
      else void load(file);
    }
    onChange();
  }
  async function load(file){
    const tile=el("li"), button=el("button",{type:"button",textContent:"×",title:"Remove image"});
    button.setAttribute("aria-label","Remove "+file.name);
    button.onclick=()=>{
      if(locked())return;
      const next=tile.nextElementSibling??tile.previousElementSibling;
      images.delete(tile);tile.remove();reset();
      (next?.lastElementChild??textarea).focus();
      onChange();
    };
    tile.append(button);list.append(tile);images.set(tile,null);
    const {image,url,problem}=await open(file).catch(()=>({problem:"could not be opened"}));
    if(!images.has(tile))return; // Removed or cleared while it loaded.
    if(problem){images.delete(tile);tile.remove();report(file,problem);}
    else{images.set(tile,url);tile.prepend(image);}
    onChange();
  }

  // The page only clears images it sent, so a problem must not outlive the next message.
  textarea.form.addEventListener("submit",reset);
  browse.onclick=()=>picker.click();
  picker.onchange=()=>{add([...picker.files]);picker.value="";textarea.focus();};
  textarea.addEventListener("paste",event=>{
    const data=event.clipboardData;
    const files=[...data?.files??[]].filter(file=>file.type.startsWith("image/"));
    // Office apps copy a picture of the text as well. Paste the text.
    if(!files.length||data.getData("text/plain"))return;
    event.preventDefault();add(files);
  });
  // The composer is hidden while a client's own terminal is open.
  const accepts=event=>hasFiles(event)&&textarea.offsetParent;
  for(const type of ["dragenter","dragover"])dropZone.addEventListener(type,event=>{
    if(!accepts(event))return;
    event.preventDefault();event.dataTransfer.dropEffect="copy";
    over=event.target;veil.hidden=false;
  });
  // A drag enters the next element before it leaves the last one.
  dropZone.addEventListener("dragleave",event=>{if(event.target===over)veil.hidden=true;});
  dropZone.addEventListener("drop",event=>{
    veil.hidden=true;
    if(!accepts(event))return;
    event.preventDefault();add([...event.dataTransfer.files]);textarea.focus();
  });
  // WebKit opens a file dropped anywhere else in place of the app.
  for(const type of ["dragover","drop"])document.addEventListener(type,event=>{
    if(event.defaultPrevented||!hasFiles(event))return;
    event.preventDefault();event.dataTransfer.dropEffect="none";
  });

  return {
    values:()=>[...images.values()].filter(Boolean),
    // Hold a message back while this is true, or it leaves without an image.
    busy:()=>[...images.values()].includes(null),
    clear(){images.clear();list.replaceChildren();reset();}
  };
}
