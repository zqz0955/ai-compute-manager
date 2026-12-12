import {randomUUID} from 'node:crypto';
import {existsSync} from 'node:fs';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';

export const personalDatabase='personal.sqlite';
const applicationId=0x41434d50;
const runsV1='id,thread,device,model,created,state,prompt,output,metrics,error';
const comparisonSchema=`CREATE TABLE comparisons(id TEXT PRIMARY KEY,title TEXT NOT NULL,created INTEGER NOT NULL,
  left_thread TEXT NOT NULL UNIQUE REFERENCES threads(id),right_thread TEXT NOT NULL UNIQUE REFERENCES threads(id),
  CHECK(left_thread<>right_thread)) STRICT;`;
const usageSchema=`CREATE TABLE key_usage(id TEXT PRIMARY KEY,lastUsedAt INTEGER,requests INTEGER NOT NULL,
  completed INTEGER NOT NULL,failed INTEGER NOT NULL,promptTokens INTEGER NOT NULL,completionTokens INTEGER NOT NULL) STRICT;`;

function validate(db) {
  const version=db.prepare('PRAGMA user_version').get().user_version;
  const tables={threads:'id,title,created',runs:version===1?runsV1:runsV1+',parameters'};
  if(version>=3) tables.comparisons='id,title,created,left_thread,right_thread';
  if(version===4) tables.key_usage='id,lastUsedAt,requests,completed,failed,promptTokens,completionTokens';
  const rows=db.prepare("SELECT name,type,strict FROM pragma_table_list WHERE schema='main' AND name<>'sqlite_schema'").all();
  const columns=db.prepare('SELECT name FROM pragma_table_xinfo(?) ORDER BY cid');
  if(db.prepare('PRAGMA application_id').get().application_id!==applicationId ||
    ![1,2,3,4].includes(version) ||
    rows.length!==Object.keys(tables).length || rows.some(row=>row.type!=='table'||row.strict!==1||!Object.hasOwn(tables,row.name)||
      columns.all(row.name).map(col=>col.name).join(',')!==tables[row.name]) ||
    db.prepare('PRAGMA quick_check(1)').get().quick_check!=='ok' ||
    db.prepare('PRAGMA foreign_key_check').get()) throw Error('PERSONAL_STORAGE_INVALID');
  return {version,integrity:'ok'};
}

export function inspectPersonalDatabase(path){
  const db=new DatabaseSync(path,{allowExtension:false,readOnly:true});
  try {
    db.exec('PRAGMA trusted_schema=OFF;');
    return validate(db);
  } finally{db.close();}
}

function openSchema(dir){
  const path=join(dir,personalDatabase),present=existsSync(path);
  const db=new DatabaseSync(path,{allowExtension:false});
  try{
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL;');
    if(!present) db.exec(`BEGIN IMMEDIATE;
      PRAGMA application_id=${applicationId}; PRAGMA user_version=4;
      CREATE TABLE threads(id TEXT PRIMARY KEY,title TEXT NOT NULL,created INTEGER NOT NULL) STRICT;
      CREATE TABLE runs(id TEXT PRIMARY KEY,thread TEXT REFERENCES threads(id),device TEXT NOT NULL,model TEXT NOT NULL,
        created INTEGER NOT NULL,state TEXT NOT NULL CHECK(state IN ('RUNNING','SUCCEEDED','FAILED','HOLD')),
        prompt TEXT,output TEXT,metrics TEXT,error TEXT,parameters TEXT) STRICT;
      CREATE INDEX runs_thread ON runs(thread,created);
      ${comparisonSchema} ${usageSchema}
      COMMIT;`);
    const {version}=validate(db);
    if(version<4){
      // 一個交易涵蓋所有缺少的結構，舊工作的參數及終態保持原值。
      db.exec('BEGIN IMMEDIATE');
      if(version===1) db.exec('ALTER TABLE runs ADD COLUMN parameters TEXT');
      if(version<3) db.exec(comparisonSchema);
      db.exec(usageSchema+' PRAGMA user_version=4;');
      validate(db);
      db.exec('COMMIT');
    }
    return db;
  }catch(error){db.close();throw error;}
}

export function migratePersonalDatabase(dir){
  if(!existsSync(join(dir,personalDatabase))) return null;
  const db=openSchema(dir);
  try{return validate(db);}
  finally{db.close();}
}

export function openPersonalStore(dir) {
  const db=openSchema(dir);
  try {
    // 上次非正常退出的工作保留待核對，不重新投送。
    db.exec("UPDATE runs SET state='HOLD',error='PERSONAL_INTERRUPTED' WHERE state='RUNNING'");
    // 游標是清單自身的公開 ID。新增資料不會推移舊頁，未知 ID 也不會回到首頁。
    function historyList(table,columns,transform){
      const select='SELECT '+columns+' FROM '+table;
      const order=' ORDER BY rowid DESC LIMIT ?';
      const recent=db.prepare(select+order);
      const older=db.prepare(select+' WHERE rowid<(SELECT rowid FROM '+table+' WHERE id=?)'+order);
      return (before=null,limit=100)=>{
        const rows=before===null?recent.all(limit):older.all(before,limit);
        return transform?rows.map(transform):rows;
      };
    }
    const thread=db.prepare('SELECT id,title,created FROM threads WHERE id=?');
    const turns=db.prepare('SELECT * FROM runs WHERE thread=? AND (? IS NULL OR rowid<(SELECT rowid FROM runs WHERE id=? AND thread=?)) ORDER BY rowid DESC LIMIT 21');
    const prior=db.prepare("SELECT prompt,output FROM runs WHERE thread=? AND state='SUCCEEDED' ORDER BY rowid DESC LIMIT 24");
    const addThread=db.prepare('INSERT INTO threads VALUES (?,?,?)');
    const addComparison=db.prepare('INSERT INTO comparisons VALUES (?,?,?,?,?)');
    const addRun=db.prepare("INSERT INTO runs VALUES (?,?,?,?,?,'RUNNING',?,NULL,NULL,NULL,?)");
    const receipt=db.prepare('SELECT id,device,model,created,state,metrics,error,parameters FROM runs WHERE id=? AND thread IS NULL');
    const finish=db.prepare("UPDATE runs SET state=?,output=CASE WHEN thread IS NULL THEN NULL ELSE ? END,metrics=?,error=? WHERE id=? AND state='RUNNING'");
    const usage=db.prepare('SELECT * FROM key_usage');
    const addUsage=db.prepare(`INSERT INTO key_usage VALUES(?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
      lastUsedAt=CASE WHEN excluded.lastUsedAt IS NULL THEN lastUsedAt ELSE max(coalesce(lastUsedAt,0),excluded.lastUsedAt) END,
      requests=requests+excluded.requests,completed=completed+excluded.completed,failed=failed+excluded.failed,
      promptTokens=promptTokens+excluded.promptTokens,completionTokens=completionTokens+excluded.completionTokens`);
    function recordKeyUse(id,time,result){
      addUsage.run(id,result?null:time,Number(!result),Number(result?.ok===true),Number(result?.ok===false),
        result?.usage?.prompt_tokens??0,result?.usage?.completion_tokens??0);
    }
    function transaction(write){
      db.exec('BEGIN IMMEDIATE');
      try{const result=write();db.exec('COMMIT');return result;}
      catch(error){db.exec('ROLLBACK');throw error;}
    }
    function withKeyUse(id,time,result,write){
      if(!id) return write();
      // 同一次磁碟提交包含工作與用量；中途退出時兩者一起保留或回復。
      return transaction(()=>{write();recordKeyUse(id,time,result);});
    }
    const project=row=>({...row,metrics:JSON.parse(row.metrics),parameters:JSON.parse(row.parameters)});
    return {
      keyUsage:()=>new Map(usage.all().map(row=>[row.id,row])),
      recordKeyUse,
      threads:historyList('threads','id,title,created'),
      hasThread:id=>Boolean(thread.get(id)),
      thread:(id,before=null)=>{
        const head=thread.get(id);
        if(!head) return null;
        const rows=turns.all(id,before,before,id),items=[];
        let bytes=0;
        for(const raw of rows.slice(0,20)){
          const row=project(raw);
          bytes+=Buffer.byteLength(JSON.stringify(row))+1;
          if(bytes>220000) break;
          items.push(row);
        }
        return {...head,before:items.length<rows.length?items.at(-1)?.id??null:null,turns:items.reverse()};
      },
      prior:id=>prior.all(id).reverse().flatMap(({prompt,output})=>[
        {role:'user',content:prompt},{role:'assistant',content:output}
      ]),
      tasks:historyList('runs','id,thread,device,model,created,state,metrics,error,parameters',project),
      comparisons:historyList('comparisons','id,title,created,left_thread,right_thread'),
      createComparison:title=>{
        const row={id:randomUUID(),title,created:Date.now(),left_thread:randomUUID(),right_thread:randomUUID()};
        return transaction(()=>{
          addThread.run(row.left_thread,title+' [A]',row.created);
          addThread.run(row.right_thread,title+' [B]',row.created);
          addComparison.run(row.id,title,row.created,row.left_thread,row.right_thread);
          return row;
        });
      },
      createThread:title=>{
        const row={id:randomUUID(),title,created:Date.now()};
        addThread.run(row.id,row.title,row.created);
        return row;
      },
      receipt:id=>{
        const row=receipt.get(id);
        if(!row) return null;
        const {device,model,created,state,metrics,error,parameters}=project(row);
        return {id,device,model:device+'/'+model,createdAt:created,state,error,
          processor:parameters?.processor??null,finishReason:metrics?.finishReason??null,usage:metrics?.usage??null};
      },
      begin:({thread,device,model,prompt,parameters,apiKey,id=randomUUID()})=>{
        const row={id,createdAt:Date.now()};
        withKeyUse(apiKey,row.createdAt,undefined,()=>
          addRun.run(row.id,thread,device,model,row.createdAt,prompt,JSON.stringify(parameters??null)));
        return row;
      },
      // 工作、收據和 Key 統計只用同一份引擎用量，失敗也不可丟棄已取得的數字。
      finish:(id,state,output,metrics,error,apiKey)=>withKeyUse(apiKey,null,{ok:state==='SUCCEEDED',usage:metrics?.usage},()=>{
        if(finish.run(state,output,metrics===null?null:JSON.stringify(metrics),error,id).changes!==1)
          throw Error('PERSONAL_STORAGE_INVALID');
      }),
      close:()=>db.close()
    };
  } catch(error){db.close();throw error;}
}
