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

function validate(db) {
  const version=db.prepare('PRAGMA user_version').get().user_version;
  const tables={threads:'id,title,created',runs:version===1?runsV1:runsV1+',parameters'};
  if(version===3) tables.comparisons='id,title,created,left_thread,right_thread';
  const rows=db.prepare("SELECT name,type,strict FROM pragma_table_list WHERE schema='main' AND name<>'sqlite_schema'").all();
  const columns=db.prepare('SELECT name FROM pragma_table_xinfo(?) ORDER BY cid');
  if(db.prepare('PRAGMA application_id').get().application_id!==applicationId ||
    ![1,2,3].includes(version) ||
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
      PRAGMA application_id=${applicationId}; PRAGMA user_version=3;
      CREATE TABLE threads(id TEXT PRIMARY KEY,title TEXT NOT NULL,created INTEGER NOT NULL) STRICT;
      CREATE TABLE runs(id TEXT PRIMARY KEY,thread TEXT REFERENCES threads(id),device TEXT NOT NULL,model TEXT NOT NULL,
        created INTEGER NOT NULL,state TEXT NOT NULL CHECK(state IN ('RUNNING','SUCCEEDED','FAILED','HOLD')),
        prompt TEXT,output TEXT,metrics TEXT,error TEXT,parameters TEXT) STRICT;
      CREATE INDEX runs_thread ON runs(thread,created);
      ${comparisonSchema}
      COMMIT;`);
    if(validate(db).version===1){
      // 舊工作沒有參數收據，保留 NULL，且遷移不轉換已持久化的工作狀態。
      db.exec('BEGIN IMMEDIATE; ALTER TABLE runs ADD COLUMN parameters TEXT; PRAGMA user_version=2;');
      validate(db);
      db.exec('COMMIT');
    }
    if(validate(db).version===2){
      db.exec('BEGIN IMMEDIATE; '+comparisonSchema+' PRAGMA user_version=3;');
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
    const list=db.prepare('SELECT id,title,created FROM threads ORDER BY rowid DESC LIMIT 100');
    const thread=db.prepare('SELECT id,title,created FROM threads WHERE id=?');
    const turns=db.prepare('SELECT * FROM runs WHERE thread=? AND (? IS NULL OR rowid<(SELECT rowid FROM runs WHERE id=? AND thread=?)) ORDER BY rowid DESC LIMIT 21');
    const prior=db.prepare("SELECT prompt,output FROM runs WHERE thread=? AND state='SUCCEEDED' ORDER BY rowid DESC LIMIT 24");
    const tasks=db.prepare('SELECT id,thread,device,model,created,state,metrics,error,parameters FROM runs ORDER BY rowid DESC LIMIT 100');
    const addThread=db.prepare('INSERT INTO threads VALUES (?,?,?)');
    const addComparison=db.prepare('INSERT INTO comparisons VALUES (?,?,?,?,?)');
    const listComparisons=db.prepare('SELECT id,title,created,left_thread,right_thread FROM comparisons ORDER BY rowid DESC LIMIT 100');
    const addRun=db.prepare("INSERT INTO runs VALUES (?,?,?,?,?,'RUNNING',?,NULL,NULL,NULL,?)");
    const finish=db.prepare("UPDATE runs SET state=?,output=CASE WHEN thread IS NULL THEN NULL ELSE ? END,metrics=?,error=? WHERE id=? AND state='RUNNING'");
    const project=row=>({...row,metrics:JSON.parse(row.metrics),parameters:JSON.parse(row.parameters)});
    return {
      threads:()=>list.all(),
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
      tasks:()=>tasks.all().map(project),
      comparisons:()=>listComparisons.all(),
      createComparison:title=>{
        const row={id:randomUUID(),title,created:Date.now(),left_thread:randomUUID(),right_thread:randomUUID()};
        db.exec('BEGIN IMMEDIATE');
        try{
          addThread.run(row.left_thread,title+' [A]',row.created);
          addThread.run(row.right_thread,title+' [B]',row.created);
          addComparison.run(row.id,title,row.created,row.left_thread,row.right_thread);
          db.exec('COMMIT');
          return row;
        }catch(error){db.exec('ROLLBACK');throw error;}
      },
      createThread:title=>{
        const row={id:randomUUID(),title,created:Date.now()};
        addThread.run(row.id,row.title,row.created);
        return row;
      },
      begin:({thread,device,model,prompt,parameters})=>{
        const row={id:randomUUID(),createdAt:Date.now()};
        addRun.run(row.id,thread,device,model,row.createdAt,prompt,JSON.stringify(parameters??null));
        return row;
      },
      finish:(id,state,output,metrics,error)=>{
        if(finish.run(state,output,metrics===null?null:JSON.stringify(metrics),error,id).changes!==1)
          throw Error('PERSONAL_STORAGE_INVALID');
      },
      close:()=>db.close()
    };
  } catch(error){db.close();throw error;}
}
