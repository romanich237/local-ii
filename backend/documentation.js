import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { root } from './config.js';
import { escapeHtml } from './rich.js';

// В боте только эти четыре раздела. Остальные примеры — в GitHub.
export const documentationSections = Object.freeze({
  api: {source:'API',title:'Методы API'},
  curl: {source:'cURL (Linux)',title:'cURL · Linux'},
  curlwin: {source:'curl.exe (Windows)',title:'curl.exe · Windows'},
  python: {source:'Python',title:'Python'},
});

async function sectionMarkdown(section, publicUrl) {
  if (!Object.hasOwn(documentationSections, section)) throw new Error('Неизвестный раздел документации');
  const markdown = await readFile(path.join(root,'docs','api.md'),'utf8');
  const title = documentationSections[section].source;
  const content = markdown.split(/^## /m).find(part=>part.startsWith(title+'\n'));
  if (!content) throw new Error('Раздел документации отсутствует: '+title);
  return content.slice(title.length).trim().replaceAll('https://ai.example.com',publicUrl);
}

// Только ограниченная разметка из нашей документации. Сначала экранируем
// весь текст, затем формируем разрешённые Rich HTML блоки.
function inline(value) {
  return escapeHtml(value)
    .replace(/\x60([^\x60]+)\x60/g,'<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g,'<b>$1</b>');
}
const stripInline = value=>value.replace(/\x60([^\x60]+)\x60/g,'$1').replace(/\*\*([^*]+)\*\*/g,'$1');
const cells = line=>line.trim().slice(1,-1).split('|').map(cell=>cell.trim());
const tableDivider = line=>/^\s*\|(?:\s*:?-{3,}:?\s*\|)+\s*$/.test(line||'');
const codeFence = /^\x60{3}([a-zA-Z0-9_+-]*)\s*$/;
const subheading = /^###\s+(.+)$/;

export function renderDocumentation(markdown) {
  const lines=markdown.split(/\r?\n/);
  const html=[];
  const text=[];
  let i=0;
  while(i<lines.length) {
    const line=lines[i];
    if(!line.trim()){i++;continue;}
    const fence=codeFence.exec(line);
    if(fence){
      i++;
      const code=[];
      while(i<lines.length&&!/^\x60{3}\s*$/.test(lines[i])) code.push(lines[i++]);
      if(i<lines.length)i++;
      const value=code.join('\n');
      const language=fence[1]?' class="language-'+escapeHtml(fence[1])+'"':'';
      html.push('<pre><code'+language+'>'+escapeHtml(value)+'</code></pre>');
      text.push(value);
      continue;
    }
    const header=subheading.exec(line);
    if(header){
      html.push('<h2>'+inline(header[1])+'</h2>');
      text.push(stripInline(header[1]));
      i++;
      continue;
    }
    if(line.startsWith('|')&&tableDivider(lines[i+1])){
      const headings=cells(line);
      i+=2;
      const rows=[];
      while(i<lines.length&&lines[i].startsWith('|')) rows.push(cells(lines[i++]));
      html.push('<table><tr>'+headings.map(cell=>'<th>'+inline(cell)+'</th>').join('')+'</tr>'+
        rows.map(row=>'<tr>'+row.map(cell=>'<td>'+inline(cell)+'</td>').join('')+'</tr>').join('')+'</table>');
      text.push(rows.map(row=>row.map(stripInline).join(' — ')).join('\n'));
      continue;
    }
    const paragraph=[line];
    i++;
    while(i<lines.length&&lines[i].trim()&&!codeFence.test(lines[i])&&!subheading.test(lines[i])&&
      !(lines[i].startsWith('|')&&tableDivider(lines[i+1]))) paragraph.push(lines[i++]);
    html.push('<p>'+paragraph.map(inline).join('<br>')+'</p>');
    text.push(paragraph.map(stripInline).join('\n'));
  }
  return {body:html.join(''),text:text.join('\n\n')};
}

export async function documentationPanel(section,publicUrl,markup) {
  const content=await sectionMarkdown(section,publicUrl);
  return {title:documentationSections[section].title,icon:'docs',markup,...renderDocumentation(content)};
}

export async function readDocumentation(section,publicUrl) {
  const content=await documentationPanel(section,publicUrl);
  return content.title+'\n\n'+content.text;
}
