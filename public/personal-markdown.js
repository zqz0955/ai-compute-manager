const node=(tag,content)=>Object.assign(document.createElement(tag),{textContent:content});
const tick=String.fromCharCode(96);
const fence=tick.repeat(3);
const inlinePattern=new RegExp(tick+'[^'+tick+'\\n]+'+tick+'|\\*\\*[^*\\n]+\\*\\*|\\*[^*\\n]+\\*|\\[[^\\]\\n]+\\]\\(https?://[^\\s)]+\\)','g');
function inline(parent,text){
  let cursor=0;
  for(const match of text.matchAll(inlinePattern)){
    parent.append(text.slice(cursor,match.index));
    const value=match[0];
    if(value.startsWith(tick)) parent.append(node('code',value.slice(1,-1)));
    else if(value.startsWith('**')) parent.append(node('strong',value.slice(2,-2)));
    else if(value.startsWith('*')) parent.append(node('em',value.slice(1,-1)));
    else{
      const end=value.indexOf('](');
      const link=node('a',value.slice(1,end));
      link.href=value.slice(end+2,-1);
      link.rel='noopener noreferrer';
      link.target='_blank';
      parent.append(link);
    }
    cursor=match.index+value.length;
  }
  parent.append(text.slice(cursor));
}

export function renderMarkdown(target,markdown){
  const lines=markdown.replace(/\r\n/g,'\n').split('\n');
  target.replaceChildren();
  target.className='markdown';
  let code=null,list=null,paragraph=null;
  for(const line of lines){
    if(code!==null){
      if(line.trim()===fence){code=null;continue;}
      code.textContent+=(code.textContent?'\n':'')+line;
      continue;
    }
    const bullet=/^\s{0,3}([-*+]|\d+[.)])\s+(.+)$/u.exec(line);
    if(bullet){
      const tag=/^\d/.test(bullet[1])?'OL':'UL';
      if(list?.tagName!==tag){list=document.createElement(tag);target.append(list);}
      const item=document.createElement('li');inline(item,bullet[2]);list.append(item);paragraph=null;
      continue;
    }
    list=null;
    if(line.startsWith(fence)){code=document.createElement('code');const pre=document.createElement('pre');pre.append(code);target.append(pre);paragraph=null;continue;}
    if(!line.trim()){paragraph=null;continue;}
    const heading=/^(#{1,4})\s+(.+)$/.exec(line);
    if(heading||line.startsWith('> ')){
      const block=document.createElement(heading?'h'+Math.min(heading[1].length+1,5):'blockquote');
      inline(block,heading?heading[2]:line.slice(2));target.append(block);paragraph=null;
    }else{
      if(!paragraph){paragraph=document.createElement('p');target.append(paragraph);}
      else paragraph.append(' ');
      inline(paragraph,line);
    }
  }
}
