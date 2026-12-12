// 只保留前頁的游標，不長期持有歷史內容。切換工作區後丟棄仍在傳輸的舊回應。
export function historyPager({container,path,get,render,notice}){
  let cursors=[null],next=null,epoch=0,pending=false,locked=false;
  const action=(label,target)=>{
    const button=document.createElement('button');
    button.type='button';button.textContent=label;
    button.onclick=()=>void load(target()).catch(error=>notice(error.message));
    return button;
  };
  const latest=action('最新',()=>[null]);
  const newer=action('較新',()=>cursors.slice(0,-1));
  const older=action('較早',()=>[...cursors,next]);
  const count=document.createElement('span');
  count.setAttribute('aria-live','polite');
  container.replaceChildren(latest,newer,count,older);
  function update(){
    container.hidden=cursors.length===1&&!next;
    container.setAttribute('aria-busy',String(pending));
    latest.hidden=cursors.length<=2;
    latest.disabled=newer.disabled=locked||pending||cursors.length===1;
    older.disabled=locked||pending||!next;
    count.textContent='第 '+cursors.length+' 頁';
  }
  async function load(target=cursors){
    const version=++epoch,before=target.at(-1);
    pending=true;update();
    try{
      const data=await get(path+(before?'?before='+encodeURIComponent(before):''));
      if(version!==epoch) return false;
      cursors=target;next=data.before??null;
      render(data);
      return true;
    }catch(error){
      if(version===epoch) throw error;
      return false;
    }finally{
      if(version===epoch){pending=false;update();}
    }
  }
  update();
  return {load,latest:()=>load([null]),get first(){return cursors.length===1;},get pending(){return pending;},
    lock(value){locked=value;update();},
    clear(){epoch++;cursors=[null];next=null;pending=locked=false;update();}};
}
