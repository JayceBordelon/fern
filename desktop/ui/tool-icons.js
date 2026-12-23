import {fern} from "./marks.js"
// The provider supplies a tool name, never markup or a path.
const wrench="M21 7.5a6 6 0 0 1-7.9 7.2L7 20.8A2.7 2.7 0 0 1 3.2 17l6.1-6.1A6 6 0 0 1 16.5 3l-4 4 4.5 4.5Z";
const pencil="m15 5 4 4M4 16 17 3a2 2 0 0 1 3 0l1 1a2 2 0 0 1 0 3L8 20l-5 1Z";
const search="M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0Zm-2 5 6 6";
const image="M5 4h14q2 0 2 2v12q0 2-2 2H5q-2 0-2-2V6q0-2 2-2ZM3 17l5-5 4 4 5-6 4 5M9 8a1 1 0 1 1-2 0 1 1 0 1 1 2 0";
const checklist="m3 6 2 2 3-4m-5 9 2 2 3-4M12 6h9m-9 7h9M3 20h18";
const globe="M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0ZM3 12h18M12 3q-8 9 0 18 8-9 0-18Z";
const paths=new Map(Object.entries({
  plan:checklist,enteredReviewMode:checklist,exitedReviewMode:checklist,
  commandExecution:"M5 4h14q2 0 2 2v12q0 2-2 2H5q-2 0-2-2V6q0-2 2-2ZM7 9l3 3-3 3m6 0h4",
  read:"M14 3H6q-2 0-2 2v14q0 2 2 2h12q2 0 2-2V9ZM14 3v6h6M8 12h8m-8 4h6",
  fileChange:pencil,write:pencil,edit:pencil,
  grep:search,glob:search,webSearch:search,findInPage:search,
  list_dir:"M3 7V5q0-2 2-2h5l3 4h6q2 0 2 2v9q0 2-2 2H5q-2 0-2-2ZM3 9h18",
  webfetch:globe,openPage:globe,browser:globe,
  computer:"M5 4h14q2 0 2 2v9q0 2-2 2H5q-2 0-2-2V6q0-2 2-2ZM12 17v4m-4 0h8",
  imageGeneration:image,imageView:image,
  collabAgentToolCall:"M12 9v6M5 15v-3h14v3M9 3h6v6H9ZM2 15h6v6H2Zm14 0h6v6h-6Z",
  tasks:checklist,contextCompaction:"M4 4l6 6m-6 0h6V4m10 16-6-6m6 0h-6v6"
}));

export function toolIcon(kind){
  const svg=document.createElementNS("http://www.w3.org/2000/svg","svg");
  svg.setAttribute("viewBox","0 0 24 24");
  svg.setAttribute("aria-hidden","true");
  if(kind==="fern"){
    svg.setAttribute("class","fern-tool");
    svg.innerHTML=fern;
    return svg;
  }
  const path=document.createElementNS(svg.namespaceURI,"path");
  path.setAttribute("d",paths.get(kind)??wrench);
  svg.append(path);
  return svg;
}
