import { createHash } from "node:crypto";

export const RECORD_LIMIT = 32768;
export const FILE_LIMIT = 32 * 1024 * 1024;
const decoder = new TextDecoder("utf-8", {fatal:true,ignoreBOM:true});
const QUOTE = 34, COMMA = 44, CR = 13, LF = 10;

export function digest(data: Uint8Array|string) {
  return createHash("sha256").update(data).digest("hex");
}

interface Span { start:number; end:number; sha:string }
export type Row = Span & ({ok:true;cells:string[]} | {ok:false;reason:string});
type Mode = "cell" | "word" | "quoted" | "closing" | "cr" | "discard";

export class CSV {
  private mode:Mode = "cell";
  private readonly bytes = Buffer.allocUnsafe(RECORD_LIMIT);
  private position = 0;
  private start = 0;
  private used = 0;
  private cell = 0;
  private cells:string[] = [];
  private fault:string|null = null;
  private hash = createHash("sha256");
  private finished = false;

  constructor(private readonly deliver:(row:Row)=>void) {}

  private error(reason:string) {
    this.fault ??= reason;
    this.mode = "discard";
  }

  private value(quoted = false) {
    const end = this.used - (quoted ? 1:0);
    try {
      let text = decoder.decode(this.bytes.subarray(this.cell,end));
      if (quoted) text = text.replace(/""/g,'"');
      if (this.cells.length>=64) {
        this.error("too many fields");
      } else {
        this.cells.push(text);
      }
    } catch {
      this.error("record contains invalid UTF-8");
    }
  }

  private emit() {
    const span={start:this.start,end:this.position,sha:this.hash.digest("hex")};
    this.deliver(this.fault ? {...span,ok:false,reason:this.fault}:{...span,ok:true,cells:this.cells});
    this.start=this.position;
    this.fault=null;
    this.mode="cell";
    this.used=0;
    this.cell=0;
    this.cells=[];
    this.hash=createHash("sha256");
  }

  private copy(byte:number) {
    if (this.used===this.bytes.length) {
      this.error("record exceeds byte limit");
    } else {
      this.bytes[this.used++]=byte;
    }
  }

  private separator(byte:number,quoted:boolean) {
    this.value(quoted);
    if (byte===LF) {
      this.emit();
    } else if (this.fault) {
      this.mode="discard";
    } else if (byte===CR) {
      this.mode="cr";
    } else {
      this.cell=this.used;
      this.mode="cell";
    }
  }

  private consume(byte:number) {
    if (this.position-this.start>RECORD_LIMIT) this.error("record exceeds byte limit");
    if (this.mode==="discard") {
      if (byte===LF) this.emit();
      return;
    }
    if (this.mode==="cr") {
      if (byte===LF) this.emit();
      else this.error("CR outside quotes must be followed by LF");
      return;
    }
    if (this.mode==="quoted") {
      this.copy(byte);
      if (byte===QUOTE && !this.fault) this.mode="closing";
      if (this.fault && byte===LF) this.emit();
      return;
    }
    if (this.mode==="closing") {
      if (byte===QUOTE) {
        this.copy(byte);
        if (!this.fault) this.mode="quoted";
      } else if (byte===COMMA || byte===LF || byte===CR) {
        this.separator(byte,true);
      } else {
        this.error("unexpected byte after closing quote");
      }
      return;
    }
    if (byte===COMMA || byte===LF || byte===CR) {
      this.separator(byte,false);
    } else if (byte===QUOTE) {
      if (this.mode==="word") this.error("quote in unquoted field");
      else this.mode="quoted";
    } else {
      this.copy(byte);
      if (!this.fault) this.mode="word";
    }
  }

  push(chunk:Buffer) {
    if (this.finished) throw new Error("reader is closed");
    if (this.position+chunk.length>FILE_LIMIT) throw new Error("input exceeds file byte limit");
    for (let n=0;n<chunk.length;n++) {
      this.hash.update(chunk.subarray(n,n+1));
      this.position++;
      this.consume(chunk[n]);
    }
  }

  finish() {
    if (this.finished) return;
    this.finished=true;
    if (this.start!==this.position) {
      this.error("record truncated at EOF");
      this.emit();
    }
  }
}

export function encode(cells:readonly string[], ending="\n") {
  if (!["\n","\r\n"].includes(ending)) throw new Error("unsupported ending");
  const row=cells.map(value=>/[",\r\n]/.test(value)?'"'+value.replace(/"/g,'""')+'"':value).join(",");
  const bytes=Buffer.from(row+ending);
  if (bytes.length>RECORD_LIMIT) throw new Error("record exceeds byte limit");
  return bytes;
}
