// A deterministic transactional store for virtual-time simulations.
// The separate workerd integration suite exercises actual SQLite and alarm persistence.
export class MemoryStorage {
  constructor(){this.records=new Map();this.alarmAt=null;this.tail=Promise.resolve();}
  async get(key) {
    if(Array.isArray(key)) return new Map(key.filter(k=>this.records.has(k)).map(k=>[k,structuredClone(this.records.get(k))]));
    return structuredClone(this.records.get(key));
  }
  async list({prefix='',limit=Infinity,reverse=false}={}) {
    const keys=[...this.records.keys()].filter(k=>k.startsWith(prefix)).sort();
    if(reverse)keys.reverse();
    return this.get(keys.slice(0,limit));
  }
  async put(key,value){if(typeof key==='object'){for(const [k,v] of Object.entries(key))this.records.set(k,structuredClone(v));}else this.records.set(key,structuredClone(value));}
  async delete(key){for(const k of Array.isArray(key)?key:[key])this.records.delete(k);}
  async getAlarm(){return this.alarmAt;}
  async setAlarm(at){this.alarmAt=Number(at);}
  async deleteAlarm(){this.alarmAt=null;}
  transaction(fn) {
    const result=this.tail.then(async()=>{
      const txn=new MemoryStorage();
      txn.records=new Map(this.records);txn.alarmAt=this.alarmAt;
      const value=await fn(txn);
      this.records=txn.records;this.alarmAt=txn.alarmAt;
      return value;
    });
    this.tail=result.catch(()=>{});return result;
  }
}
