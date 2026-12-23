use serde::Deserialize;
use serde_json::{json, Value};
use sha1::{Digest,Sha1};
use std::{collections::{BTreeSet,HashMap},fs::{self,File,OpenOptions},io::{self,BufRead,Read,Seek,SeekFrom,Write},path::PathBuf};

const LIMIT:usize=512<<20;
const MERGE:usize=16<<20;
#[derive(Deserialize)]
struct Source { file:usize, offset:u64 }
#[derive(Deserialize)]
struct Step { id:usize,file:usize,offset:u64,len:usize,sha:String,src:Option<Source>,
    stash:bool, reuse:bool, download:bool }
#[derive(Deserialize)]
struct Plan { version:u8,root:PathBuf,files:Vec<String>,steps:Vec<Step>,start:usize,width:usize,budget:usize }
type Result<T> = std::result::Result<T,Box<dyn std::error::Error>>;
fn event(out:&mut impl Write,v:Value)->Result<()> {
    serde_json::to_writer(&mut *out,&v)?;
    out.write_all(b"\n")?; out.flush()?; Ok(())
}
fn valid(bytes:&[u8],s:&Step)->bool {
    if bytes.len()!=s.len {return false;}
    let hash=Sha1::digest(bytes);
    const HEX:&[u8]=b"0123456789abcdef";
    hash.iter().zip(s.sha.as_bytes().chunks_exact(2))
        .all(|(b,p)| HEX[(b>>4) as usize]==p[0] && HEX[(b&15) as usize]==p[1])
}
fn read(f:&mut File,offset:u64,len:usize)->Result<Vec<u8>> {
    f.seek(SeekFrom::Start(offset))?;
    let mut data=vec![0;len];
    let mut n=0;
    while n<len {
        match f.read(&mut data[n..]) {
            Ok(0)=>break, Ok(k)=>n+=k,
            Err(e) if e.kind()==io::ErrorKind::Interrupted=>continue, Err(e)=>return Err(e.into())
        }
    }
    data.truncate(n); Ok(data)
}
fn execute(plan:Plan,input:&mut impl BufRead,out:&mut impl Write)->Result<()> {
    if plan.version!=1 || plan.width==0 || plan.width>256 || plan.budget>LIMIT-MERGE ||
        plan.start>plan.steps.len() {return Err("invalid worker plan header".into());}
    let root=plan.root.canonicalize()?;
    let mut files=Vec::new();
    for name in &plan.files {
        let mut p=root.clone();
        for part in name.split(['/', '\\']) {
            if part.is_empty() || part==".." || part=="." || part.contains(':') || part.ends_with(['.',' ']) {
                return Err("invalid path component".into());
            }
            p.push(part);
            let metadata=fs::symlink_metadata(&p)?;
            #[cfg(windows)] {
                use std::os::windows::fs::MetadataExt;
                if metadata.file_attributes() & 0x400 != 0 {return Err("linked path".into());}
            }
            if metadata.file_type().is_symlink() {return Err("linked path".into());}
        }
        let p=p.canonicalize()?;
        if !p.starts_with(&root) || !p.is_file() {return Err("expected file within worker root".into());}
        files.push(OpenOptions::new().read(true).write(true).open(p)?);
    }
    let sizes=files.iter().map(|f|f.metadata().map(|m|m.len())).collect::<io::Result<Vec<_>>>()?;
    let mut used=vec![Vec::new();files.len()];
    let (mut live,mut peak,mut max)=(0,0,0);
    let mut held=HashMap::new();
    for s in &plan.steps {
        if s.len==0 || s.len>plan.budget || s.sha.len()!=40 || !s.sha.bytes().all(|b| b.is_ascii_digit()||(b'a'..=b'f').contains(&b)) ||
            sizes.get(s.file).is_none_or(|size| s.offset.checked_add(s.len as u64).is_none_or(|end| end>*size)) ||
            s.src.as_ref().is_some_and(|v|v.file>=files.len()||v.offset.checked_add(s.len as u64).is_none()) {
            return Err("invalid worker range".into());
        }
        max=max.max(s.len);
        if s.stash {
            if s.src.is_none() || held.insert(s.id,s.len).is_some(){return Err("invalid reservation".into());}
            live+=s.len;
            peak=peak.max(live);
        } else {
            if s.reuse {
                if held.remove(&s.id)!=Some(s.len){return Err("invalid reserved block".into());}
                live-=s.len;
            }
            used[s.file].push((s.offset,s.offset+s.len as u64));
        }
    }
    if live!=0 || peak+plan.budget+MERGE+2*max>LIMIT {return Err("worker memory limit".into());}
    for ranges in &mut used {
        ranges.sort_unstable();
        if ranges.windows(2).any(|x| x[0].1>x[1].0) {return Err("worker destination overlap".into());}
    }
    drop(used);
    let mut i=plan.start;
    let mut reserved=HashMap::new();
    let mut dirty=BTreeSet::new();
    while i<plan.steps.len() {
        let end=plan.steps.len().min(i+plan.width).min(i.div_ceil(2000)*2000+1);
        let (mut j,mut bytes)=(i,0);
        while j<end && bytes+plan.steps[j].len<=plan.budget {bytes+=plan.steps[j].len; j+=1;}
        let mut writes=Vec::new();
        let mut logical=0;
        for s in &plan.steps[i..j] {
            let data=if s.reuse && !s.stash {reserved.remove(&s.id)}
                else if let Some(src)=&s.src {
                    let data=read(&mut files[src.file],src.offset,s.len)?;
                    valid(&data,s).then_some(data)
                } else {None};
            if s.stash {
                if let Some(data)=data {reserved.insert(s.id,data);}
                continue;
            }
            logical+=s.len;
            dirty.insert(s.file);
            let data=if let Some(buf)=data {buf}
                else {
                    if valid(&read(&mut files[s.file],s.offset,s.len)?,s){continue;}
                    event(out,json!({"need":s.id,"len":s.len,"sha":s.sha,"download":s.download}))?;
                    let mut data=vec![0;s.len];
                    input.read_exact(&mut data)?;
                    if !valid(&data,s) {return Err("invalid replacement chunk".into());}
                    data
                };
            writes.push((s.file,s.offset,data));
        }
        writes.sort_unstable_by_key(|(f,p,_)|(*f,*p));
        let mut a=0;
        while a<writes.len() {
            let (f,p)=(writes[a].0,writes[a].1);
            let mut end=a+1;
            let mut bytes=writes[a].2.len();
            while end<writes.len() && writes[end].0==f && writes[end].1==p+bytes as u64 &&
                bytes+writes[end].2.len()<=MERGE {
                bytes+=writes[end].2.len();
                end+=1;
            }
            files[f].seek(SeekFrom::Start(p))?;
            if end==a+1 {files[f].write_all(&writes[a].2)?;}
            else {
                let mut merged=Vec::with_capacity(bytes);
                for (_,_,part) in &writes[a..end] {merged.extend_from_slice(part);}
                files[f].write_all(&merged)?;
            }
            a=end;
        }
        i=j;
        if (i-1)%2000==0 || i==plan.steps.len() {
            for f in &dirty {files[*f].sync_all()?;}
            dirty.clear();
            event(out,json!({"step":i,"bytes":logical}))?;
            let mut ack=[0];
            input.read_exact(&mut ack)?;
            if ack!=[1]{return Err("checkpoint not acknowledged".into());}
        } else {event(out,json!({"bytes":logical}))?;}
    }
    Ok(())
}
fn main() -> Result<()> {
    let mut input=io::stdin().lock();
    let mut out=io::stdout().lock();
    let mut line=String::new();
    let n=(&mut input).take(64<<20).read_line(&mut line)?;
    if n==0 || !line.ends_with('\n'){return Err("missing plan".into());}
    execute(serde_json::from_str(&line)?,&mut input,&mut out)?;
    event(&mut out,json!({"done":true}))
}
