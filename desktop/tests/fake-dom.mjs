import {registerHooks} from "node:module"

// The viewer has its own DOM suite. Exercise its public layout contract here.
registerHooks({resolve(specifier,context,next){
  if(specifier==="./viewer.js")return {url:new URL("./pane.mjs",import.meta.url).href,shortCircuit:true}
  return next(specifier,context)
}})

// A small DOM for tests of the live layer: elements, classes, attributes and events.
export function fakeDom(){
  const listeners={}, animations=[];
  let root=null;
  class Node{
    matches(){return false}
    removeAttribute(name){delete this.attributes[name]}
    toggleAttribute(name,on){if(on)this.setAttribute(name,"")
      else this.removeAttribute(name)}
    constructor(tag){
      Object.assign(this,{localName:tag,children:[],parentNode:null,dataset:{},attributes:{},hidden:false,
        text:"",value:"",classes:new Set(),clientWidth:730,offsetHeight:70,offsetTop:0,scrollLeft:0,scrollTop:0,active:new Set()});
      this.style={setProperty:(k,v)=>{this.style[k]=v;}};
    }
    get className(){return [...this.classes].join(" ");}
    set className(value){this.classes=new Set(String(value).split(/\s+/).filter(Boolean));}
    get classList(){
      const c=this.classes;
      return {add:(...names)=>names.forEach(n=>c.add(n)),remove:(...names)=>names.forEach(n=>c.delete(n)),
        contains:n=>c.has(n),toggle:(n,on=!c.has(n))=>{on?c.add(n):c.delete(n);return on;}};
    }
    insertBefore(node,next){
      if(typeof node==="string")node=Object.assign(new Node("#text"),{text:node})
      node.remove();node.parentNode=this;
      const at=next?this.children.indexOf(next):-1;
      if(at<0)this.children.push(node);else this.children.splice(at,0,node);
      return node;
    }
    append(...nodes){for(const node of nodes)this.insertBefore(node,null);}
    remove(){
      if(!this.parentNode)return;
      if(this.contains(document.activeElement))document.activeElement=root;
      this.parentNode.children.splice(this.parentNode.children.indexOf(this),1);
      this.parentNode=null;
    }
    replaceChildren(...nodes){for(const node of [...this.children])node.remove();this.text="";this.append(...nodes);}
    get textContent(){return this.children.length?this.children.map(n=>n.textContent).join(""):this.text;}
    set textContent(value){for(const node of [...this.children])node.remove();this.text=String(value);}
    setAttribute(k,v){this.attributes[k]=String(v);}
    getAttribute(k){return this.attributes[k]??null;}
    get isConnected(){let n=this;while(n.parentNode)n=n.parentNode;return n===root;}
    contains(node){for(let n=node;n;n=n.parentNode)if(n===this)return true;return false;}
    addEventListener(){}
    focus(){globalThis.document.activeElement=this;}
    requestSubmit(){this.onsubmit(new Event("submit",{cancelable:true}));}
    scrollIntoView(){}
    get offsetWidth(){return this.clientWidth;}
    getBoundingClientRect(){return {left:0,top:400,bottom:400+this.offsetHeight,width:this.clientWidth,height:this.offsetHeight};}
    animate(keys){
      const animation={keys,cancel:()=>this.active.delete(animation)};
      this.active.add(animation);
      animations.push(animation);
      return animation;
    }
    getAnimations({subtree=false}={}){
      return subtree?[...this.active,...this.children.flatMap(n=>n.getAnimations({subtree}))]:[...this.active];
    }
    querySelector(selector){return selector.startsWith(".")?this.children.map(n=>n.find(selector.slice(1))).find(Boolean)??null:null;}
    find(cls){return this.classes.has(cls)?this:this.children.map(n=>n.find(cls)).find(Boolean);}
    all(cls){return [...(this.classes.has(cls)?[this]:[]),...this.children.flatMap(n=>n.all(cls))];}
  }
  root=new Node("body");
  const ids={};
  globalThis.document={
    createElement:tag=>new Node(tag),createElementNS:(ns,tag)=>new Node(tag),activeElement:null,
    body:root,documentElement:{style:{setProperty(){}},dataset:{}},
    getElementById:id=>ids[id]??=Object.assign(root.insertBefore(new Node("div"),null),{id}),
    querySelectorAll:selector=>selector==="#messages .identity-line"?(ids.messages?.all("identity-line")??[]):[],
    addEventListener:(type,f)=>(listeners[type]??=[]).push(f),
    dispatchEvent:event=>{for(const f of listeners[event.type]??[])f(event);return true;}
  };
  globalThis.matchMedia=()=>({matches:true,addEventListener(){}});
  globalThis.innerHeight=800
  globalThis.innerWidth=1200
  globalThis.ResizeObserver=class{observe(){}};
  const events=new EventTarget();
  globalThis.addEventListener=events.addEventListener.bind(events);
  return {root,Node,animations,node:id=>globalThis.document.getElementById(id)};
}
