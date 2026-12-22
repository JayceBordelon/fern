// A small DOM for tests of the live layer: elements, classes, attributes and events.
export function fakeDom(){
  const listeners={};
  let root=null;
  class Node{
    constructor(tag){
      Object.assign(this,{localName:tag,children:[],parentNode:null,dataset:{},attributes:{},hidden:false,
        text:"",value:"",classes:new Set()});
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
      node.remove();node.parentNode=this;
      const at=next?this.children.indexOf(next):-1;
      if(at<0)this.children.push(node);else this.children.splice(at,0,node);
      return node;
    }
    append(...nodes){for(const node of nodes)this.insertBefore(node,null);}
    remove(){if(this.parentNode){this.parentNode.children.splice(this.parentNode.children.indexOf(this),1);this.parentNode=null;}}
    replaceChildren(...nodes){for(const node of [...this.children])node.remove();this.text="";this.append(...nodes);}
    get textContent(){return this.children.length?this.children.map(n=>n.textContent).join(""):this.text;}
    set textContent(value){for(const node of [...this.children])node.remove();this.text=String(value);}
    setAttribute(k,v){this.attributes[k]=String(v);}
    getAttribute(k){return this.attributes[k]??null;}
    get isConnected(){let n=this;while(n.parentNode)n=n.parentNode;return n===root;}
    contains(node){for(let n=node;n;n=n.parentNode)if(n===this)return true;return false;}
    addEventListener(){}
    focus(){globalThis.document.activeElement=this;}
    querySelector(selector){return selector.startsWith(".")?this.children.map(n=>n.find(selector.slice(1))).find(Boolean)??null:null;}
    find(cls){return this.classes.has(cls)?this:this.children.map(n=>n.find(cls)).find(Boolean);}
    all(cls){return [...(this.classes.has(cls)?[this]:[]),...this.children.flatMap(n=>n.all(cls))];}
  }
  root=new Node("body");
  const ids={};
  globalThis.document={
    createElement:tag=>new Node(tag),createElementNS:(ns,tag)=>new Node(tag),activeElement:null,
    documentElement:{style:{setProperty(){}},dataset:{}},
    getElementById:id=>ids[id]??=Object.assign(root.insertBefore(new Node("div"),null),{id}),
    querySelectorAll:selector=>selector==="#messages .identity-line"?(ids.messages?.all("identity-line")??[]):[],
    addEventListener:(type,f)=>(listeners[type]??=[]).push(f),
    dispatchEvent:event=>{for(const f of listeners[event.type]??[])f(event);return true;}
  };
  globalThis.matchMedia=()=>({matches:true,addEventListener(){}});
  return {root,Node,node:id=>globalThis.document.getElementById(id)};
}
