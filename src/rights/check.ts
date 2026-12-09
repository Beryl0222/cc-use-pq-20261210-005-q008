export function obj(value:unknown,label:string):Record<string,unknown> {
  if (!value || typeof value!=="object" || Array.isArray(value)) throw new Error(label+" needs an object");
  return value as Record<string,unknown>;
}

export function fields(data:Record<string,unknown>, allowed:readonly string[],name:string) {
  const extra=Object.keys(data).find(key=>!allowed.includes(key));
  if (extra) throw new Error(name+" has unknown field "+extra);
}

export function id(value:unknown,name:string) {
  if (typeof value!=="string" || !/^[A-Za-z][A-Za-z0-9_-]{0,39}$/.test(value)) throw new Error("invalid "+name);
  return value;
}

export function integer(value:unknown,name:string,min=0,max=1_000_000):number {
  const actual=typeof value==="string" && /^(0|[1-9][0-9]{0,8})$/.test(value)?Number(value):value;
  if (typeof actual!=="number" || !Number.isSafeInteger(actual) || actual<min || actual>max) {
    throw new Error(name+" outside integer bounds");
  }
  return actual;
}

export function words(value:unknown,name:string,max=280) {
  if (typeof value!=="string" || !value.trim() || Buffer.byteLength(value)>max || value.includes("\0")) {
    throw new Error("invalid "+name);
  }
  return value.normalize("NFC");
}

export function list<T>(value:unknown,name:string,min:number,max:number,read:(item:unknown)=>T) {
  if (!Array.isArray(value) || value.length<min || value.length>max) throw new Error("invalid "+name+" count");
  return value.map(read);
}

export function order(a:string,b:string) {
  return a<b?-1:a>b?1:0;
}

export function distinct(values:readonly string[],name:string) {
  if (new Set(values).size!==values.length) throw new Error("duplicate "+name);
}

export function checksum(value:unknown,name:string) {
  if (typeof value!=="string" || !/^[0-9a-f]{64}$/.test(value)) throw new Error("invalid "+name);
  return value;
}
