const types=["image/png","image/jpeg","image/gif","image/webp","image/heic","image/heif"];
const maxImages=5;
// Match the native cap on the encoded body. Leave small originals intact.
const maxBase64=5*1024*1024, maxSide=1568;
const unsupported="is not a PNG, JPEG, GIF, WebP or HEIC image";
const heicProblem="could not be opened as HEIC here. Export it as JPEG or PNG and try again";

const el=(tag,props)=>Object.assign(document.createElement(tag),props);
const hasFiles=event=>!!event.dataTransfer?.types.includes("Files");

// A file name and its reported type can both be wrong. The content decides.
export function imageType(bytes){
  const head=String.fromCharCode(...bytes.subarray(0,12));
  if(head.startsWith("\x89PNG\r\n\x1a\n"))return "image/png";
  if(head.startsWith("\xff\xd8\xff"))return "image/jpeg";
  if(/^GIF8[79]a/.test(head))return "image/gif";
  if(/^RIFF[^]{4}WEBP/.test(head))return "image/webp";
  if(/^.{4}ftyp(heic|heix|mif1)$/s.test(head))return "image/heic";
}

// Read the encoded size before handing a potentially huge bitmap to WebKit.
function dimensions(bytes,type){
  const data=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
  const tag=i=>String.fromCharCode(...bytes.subarray(i,i+4));
  const u16=(i,little=false)=>data.getUint16(i,little);
  const u32=(i,little=false)=>data.getUint32(i,little);
  if(type==="image/png"&&tag(12)==="IHDR")return [u32(16),u32(20)];
  if(type==="image/gif")return [u16(6,true),u16(8,true)];
  if(type==="image/webp"){
    switch(tag(12)){
      case "VP8 ":return [u16(26,true)&0x3fff,u16(28,true)&0x3fff];
      case "VP8L":return [1+(u32(21,true)&0x3fff),1+((u32(21,true)>>>14)&0x3fff)];
      case "VP8X":return [1+(u32(24,true)&0xffffff),1+(u32(26,true)>>>8)];
    }
  }
  if(type==="image/jpeg"){
    // Skip metadata segments up to the first start-of-frame marker.
    let i=2;
    while(bytes[i]===0xff){
      while(bytes[i]===0xff)i++;
      const marker=bytes[i++], size=u16(i);
      if(size<2||marker===0xda||marker===0xd9)break;
      if(marker>=0xc0&&marker<=0xcf&&![0xc4,0xc8,0xcc].includes(marker))return [u16(i+5),u16(i+3)];
      i+=size;
    }
  }
  if(type==="image/heic"){
    // HEIF stores image and tile sizes in the item property container.
    let start=0,end=bytes.length,width=0,height=0;
    for(const box of ["meta","iprp","ipco","ispe"]){
      let i=start;
      for(;i+8<=end;){
        const size=u32(i);
        if(size<8||i+size>end)return;
        if(tag(i+4)===box){
          if(box!=="ispe"){
            start=i+(box==="meta"?12:8);end=i+size;break;
          }
          if(size<20)return;
          width=Math.max(width,u32(i+12));height=Math.max(height,u32(i+16));
        }
        i+=size;
      }
      if(box!=="ispe"&&i+8>end)return;
    }
    return [width,height];
  }
}

function preview(file,url){
  return {image:el("img",{alt:file.name,title:file.name,draggable:false,src:url}),url};
}

function resize(file,source,type){
  const {width,height}=source;
  const canvas=el("canvas",{}), context=canvas.getContext("2d");
  // Preserve transparency and fine text. Redraw from the original on each smaller pass.
  const format=type==="image/jpeg"||type==="image/heic"?"image/jpeg":"image/png";
  try{
    let scale=Math.min(1,maxSide/Math.max(width,height));
    for(let i=0;i<5;i++,scale*=.75){
      canvas.width=Math.max(1,Math.round(width*scale));
      canvas.height=Math.max(1,Math.round(height*scale));
      context.imageSmoothingQuality="high";
      context.drawImage(source,0,0,canvas.width,canvas.height);
      const url=canvas.toDataURL(format,.9-i*.08);
      const prefix="data:"+format+";base64,";
      if(url.startsWith(prefix)&&url.length>prefix.length&&url.length-prefix.length<=maxBase64)
        return preview(file,url);
    }
  }finally{canvas.width=0;}
  return {problem:"could not fit the 5 MiB encoded image limit after resizing"};
}

async function open(file){
  // An oversized original need never become a base64 string.
  const large=4*Math.ceil(file.size/3)>maxBase64;
  const bytes=new Uint8Array(await (large?file.slice(0,1024*1024):file).arrayBuffer());
  const type=imageType(bytes);
  const heic=type==="image/heic"||["image/heic","image/heif"].includes(file.type);
  if(!type)return {problem:heic?heicProblem:unsupported};
  let size;
  try{size=dimensions(bytes,type);}catch{ /* Truncated header. */ }
  const [width,height]=size||[];
  if(!width||!height)return {problem:heic?heicProblem:"has unreadable image dimensions"};
  if(Math.max(width,height)>8000||width*height>24000000)
    return {problem:"exceeds 8,000 pixels on a side or 24 megapixels. Resize it before attaching"};
  if(large||type==="image/heic"||Math.max(width,height)>maxSide){
    let source;
    try{source=await createImageBitmap(file,{imageOrientation:"from-image"});}
    catch{return {problem:heic?heicProblem:"could not be opened"};}
    try{return resize(file,source,type);}
    finally{source.close();}
  }
  let binary="";
  for(let i=0;i<bytes.length;i+=8192)binary+=String.fromCharCode(...bytes.subarray(i,i+8192));
  const url="data:"+type+";base64,"+btoa(binary);
  const image=el("img",{alt:file.name,title:file.name,draggable:false});
  await new Promise((resolve,reject)=>Object.assign(image,{onload:resolve,onerror:reject,src:url}));
  await image.decode();
  return {image,url};
}

export function initImages(mount,dropZone,textarea,onChange){
  const images=new Map(); // Each tile and its data URL, or null while it loads.
  let problems=[], over;
  const list=el("ul",{className:"image-list"});
  list.setAttribute("aria-label","Attached images");
  const note=el("p",{className:"image-note"});
  note.setAttribute("role","alert");
  const picker=el("input",{type:"file",accept:types.join(),multiple:true,hidden:true});
  const veil=el("div",{className:"image-veil",textContent:"Drop images to attach",hidden:true});
  mount.append(list,note,picker);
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
      const problem=!types.includes(file.type)?unsupported:
        images.size>=maxImages?"is over the limit of "+maxImages+" images":"";
      if(problem)report(file,problem);
      else void load(file);
    }
    onChange();
  }
  async function load(file,restored){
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
    const {image,url,problem}=restored?preview(file,restored)
      :await open(file).catch(()=>({problem:"could not be opened"}));
    if(!images.has(tile))return; // Removed or cleared while it loaded.
    if(problem){images.delete(tile);tile.remove();report(file,problem);}
    else{images.set(tile,url);tile.prepend(image);}
    onChange();
  }

  // The page only clears images it sent, so a problem must not outlive the next message.
  textarea.form.addEventListener("submit",reset);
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
    browse:()=>picker.click(),
    restore(urls){
      if(images.size+urls.length>maxImages){
        note.textContent="Reattach the previous images after removing other attachments.";
        return;
      }
      urls.forEach((url,i)=>void load({name:"Restored image "+(i+1)},url));
    },
    values:()=>[...images.values()].filter(Boolean),
    // Hold a message back while this is true, or it leaves without an image.
    busy:()=>[...images.values()].includes(null),
    clear(){images.clear();list.replaceChildren();reset();}
  };
}
