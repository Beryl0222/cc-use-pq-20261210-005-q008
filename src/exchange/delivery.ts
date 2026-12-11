import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { checksum,id,integer } from "../rights/check.js";
import { CSV,digest,encode,FILE_LIMIT,type Row } from "./csv.js";

export interface Header { partner:string; id:string; received:number }
export interface Origin { file:string; delivery:string; partner:string; start:number; end:number; sha:string }
export interface Entry { cells:string[]; origin:Origin }
interface Fault { at:number; reason:string }
export interface Delivery {
  label:string; header:Header|null; open:Origin|null; start:number; end:number; sha:string;
  valid:boolean; entries:Entry[]; faults:Fault[];
}
export interface Source {
  label:string; sha:string; length:number; deliveries:Delivery[]; faults:Fault[];
}

type Valid=Extract<Row,{ok:true}>;
const MAX_ENTRIES=12000;

function header(cells:string[]):Header {
  if (cells.length!==5 || cells[1]!=="1") throw new Error("wrong delivery opening");
  return {partner:id(cells[2],"partner"),id:id(cells[3],"delivery"),received:integer(cells[4],"receipt")};
}

class Pending {
  readonly start:number;
  private end:number;
  private readonly content=createHash("sha256");
  private readonly full=createHash("sha256");
  private readonly faults:Fault[]=[];
  private readonly entries:Entry[]=[];
  private head:Header|null=null;
  private opened:Origin|null=null;

  constructor(private readonly file:string,row:Valid) {
    this.start=row.start;
    this.end=row.end;
    this.take(row);
    try {
      this.head=header(row.cells);
    } catch(e) {
      if (!(e instanceof Error)) throw e;
      this.failure(row.start,e.message);
    }
    if (this.head) {
      this.opened={file:this.file,delivery:this.head.id,partner:this.head.partner,
        start:row.start,end:row.end,sha:row.sha};
    }
  }

  opening():Origin|null {
    return this.opened;
  }

  private take(row:Row) {
    this.end=row.end;
    this.full.update(Buffer.from(row.sha,"hex"));
  }

  private failure(at:number,reason:string) {
    if (this.faults.length<32) this.faults.push({at,reason});
  }

  append(row:Row) {
    this.take(row);
    if (!row.ok) {
      this.failure(row.start,row.reason);
      return;
    }
    if (!this.head) return;
    if (this.entries.length>=MAX_ENTRIES) {
      this.failure(row.start,"too many records in delivery");
      return;
    }
    this.content.update(Buffer.from(row.sha,"hex"));
    this.entries.push({cells:row.cells,origin:{file:this.file,delivery:this.head.id,partner:this.head.partner,
      start:row.start,end:row.end,sha:row.sha}});
  }

  finish(row?:Valid):Delivery {
    if (!row) this.failure(this.end,"delivery closing absent");
    else {
      this.take(row);
      try {
        if (row.cells.length!==3) throw new Error("incorrect close shape");
        if (integer(row.cells[1],"row count",0,MAX_ENTRIES)!==this.entries.length) this.failure(row.start,"close count disagrees");
        if (checksum(row.cells[2],"close digest")!==this.content.digest("hex")) this.failure(row.start,"close digest disagrees");
      } catch(e) {
        if (!(e instanceof Error)) throw e;
        this.failure(row.start,e.message);
      }
    }
    return {label:this.file,header:this.head,open:this.opened,start:this.start,end:this.end,sha:this.full.digest("hex"),
      valid:!!this.head&&!this.faults.length,faults:this.faults,entries:this.faults.length?[]:this.entries};
  }
}

class Input {
  private pending:Pending|null=null;
  private readonly batches:Delivery[]=[];
  private readonly faults:Fault[]=[];
  private readonly sha=createHash("sha256");
  private length=0;
  private readonly scanner=new CSV(row=>this.dispatch(row));

  constructor(private readonly label:string) {}

  private store(row:Delivery) {
    if (this.batches.length===2048) throw new Error("too many deliveries");
    this.batches.push(row);
  }

  private dispatch(row:Row) {
    if (row.ok && row.cells[0]==="OPEN") {
      if (this.pending) this.store(this.pending.finish());
      this.pending=new Pending(this.label,row);
      return;
    }
    if (!this.pending) {
      if (this.faults.length<32) this.faults.push({at:row.start,reason:row.ok?"record outside a delivery":row.reason});
    } else if (row.ok && row.cells[0]==="CLOSE") {
      this.store(this.pending.finish(row));
      this.pending=null;
    } else this.pending.append(row);
  }

  push(bytes:Buffer) {
    this.scanner.push(bytes);
    this.length+=bytes.length;
    this.sha.update(bytes);
  }

  finish():Source {
    this.scanner.finish();
    if (this.pending) this.store(this.pending.finish());
    return {label:this.label,sha:this.sha.digest("hex"),length:this.length,deliveries:this.batches,faults:this.faults};
  }
}

export function readChunks(label:string,chunks:Iterable<Buffer>) {
  const input=new Input(label);
  for (const bytes of chunks) input.push(bytes);
  return input.finish();
}

export async function read(label:string,filename:string,width:number) {
  const fd=await open(filename,constants.O_RDONLY|constants.O_NONBLOCK);
  try {
    const before=await fd.stat({bigint:true});
    if (!before.isFile() || before.size>BigInt(FILE_LIMIT)) throw new Error("source is not a bounded regular file");
    const sequence=new Input(label);
    for await (const bytes of fd.createReadStream({autoClose:false,highWaterMark:width})) sequence.push(bytes as Buffer);
    const out=sequence.finish();
    const after=await fd.stat({bigint:true});
    if (BigInt(out.length)!==before.size||after.size!==before.size||after.mtimeNs!==before.mtimeNs||
      after.ctimeNs!==before.ctimeNs) throw new Error("source changed during read");
    return out;
  } finally {
    await fd.close();
  }
}

export function pack(head:Header,rows:string[][],ending="\n") {
  if (rows.length>MAX_ENTRIES) throw new Error("too many records");
  const open=encode(["OPEN","1",head.partner,head.id,String(head.received)],ending);
  const accepted=rows.map(row=>{
    if (row[0]==="OPEN" || row[0]==="CLOSE") throw new Error("nested closing or opening");
    return encode(row,ending);
  });
  const body=createHash("sha256");
  let length=open.length;
  for (const part of accepted) {
    length+=part.length;
    if (length>FILE_LIMIT) throw new Error("delivery exceeds file limit");
    body.update(Buffer.from(digest(part),"hex"));
  }
  const close=encode(["CLOSE",String(accepted.length),body.digest("hex")],ending);
  if (length+close.length>FILE_LIMIT) throw new Error("delivery exceeds file limit");
  return Buffer.concat([open,...accepted,close]);
}
