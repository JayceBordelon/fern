// Reuse Heldout's vector mark. Never sample the transparent web favicon.
import {Resvg} from "@resvg/resvg-js";
import {readFileSync,writeFileSync,mkdirSync} from "node:fs";
import {fileURLToPath} from "node:url";
const base=new URL("../../",import.meta.url);
const read=path=>readFileSync(new URL(path,base),"utf8");
const {tones,desktop}=JSON.parse(read("cli/assets/palette.json"));
const color={...desktop.colors,...Object.fromEntries(Object.entries(tones).map(([k,v])=>[k,v.hex]))};
const [,x,y,mark]=read("assets/heldout-mark.svg").match(/<g transform="translate\((\S+) (\S+)\)">(.*?)<\/g>/s);
const tile="M32 6H40C46.7 6 50.1 6 53.3 8.6C56.7 11.3 58 14.9 58 22V42C58 49.1 56.7 52.7 53.3 55.4C50.1 58 46.7 58 40 58H24C17.3 58 13.9 58 10.7 55.4C7.3 52.7 6 49.1 6 42V22C6 14.9 7.3 11.3 10.7 8.6C13.9 6 17.3 6 24 6Z";
const palettes={
  light:["title","sprout","bank","forest","crozier","glow"],
  dark:["glow","dusk","sprout","frond","cream","mint"],
};
const folder=new URL("desktop/dock/",base);
export function icon(mode){
  const [top,bottom,green,stem,bud,rim]=palettes[mode].map(k=>color[k]);
  const glyph=mark.replaceAll(new RegExp(color.frond,"ig"),"url(#green)")
    .replace(/(<circle cx="\S+" cy="\S+") [^>]+>/,'$1 r="4.8" fill="'+bud+'" stroke="'+stem+'" stroke-width="1.4"/>');
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 64 64">
    <defs>
      <linearGradient id="tile" x2=".3" y2="1"><stop stop-color="${top}"/><stop offset="1" stop-color="${bottom}"/></linearGradient>
      <linearGradient id="green" x2=".1" y2="1"><stop stop-color="${green}"/><stop offset="1" stop-color="${stem}"/></linearGradient>
      <filter id="shadow" x="-30%" y="-30%" width="160%" height="160%"><feGaussianBlur stdDeviation="1.15"/></filter>
    </defs>
    <path d="${tile}" fill="${color.background}" opacity=".23" transform="translate(0 1.35)" filter="url(#shadow)"/>
    <path d="${tile}" fill="url(#tile)" stroke="${rim}" stroke-opacity=".32" stroke-width=".55"/>
    <g transform="translate(32 32) scale(.76) translate(${x-32} ${y-32})">${glyph}</g>
  </svg>`;
}
export function render(mode,size=1024){
  return new Resvg(icon(mode),{fitTo:{mode:"width",value:size}}).render();
}
if(process.argv[1]===fileURLToPath(import.meta.url)){
  mkdirSync(folder,{recursive:true});
  for(const mode of Object.keys(palettes))writeFileSync(new URL(mode+".png",folder),render(mode).asPng());
}
