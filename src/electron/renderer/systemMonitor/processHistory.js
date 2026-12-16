// @ts-check
'use strict';

// Dashboard only. Keep one number per field and sample, sharing the time axis between
// all rows. A missing revision is a gap, never a continuation of the last rate.
(function () {
  /** @typedef {'cpu'|'gpu'|'ram'|'read'|'write'} Field */
  /** @typedef {Partial<Record<Field,number|null>> & {name:string,pid:number,start?:number}} Process */
  const capacity = 320; // 15 minutes at the sampler's minimum 2850 ms interval.
  /** @type {Field[]} */
  const fields = ['cpu','gpu','ram','read','write'];
  const width = fields.length;
  /** @param {Process} task */
  const identity = task => task.pid+'-'+(task.start ?? task.name);

  function create() {
    const times = new Float64Array(capacity);
    let index = 0;
    /** @type {Map<string,{values:Float32Array, since:number}>} */
    let tracks = new Map();
    /** @param {number} at @param {Process[]} rows @param {Process[]} groups */
    function record(at,rows,groups) {
      times[index%capacity] = at;
      const next = new Map();
      for (const [prefix,list] of /** @type {const} */ ([['p',rows],['g',groups]])) {
        for (const task of list) {
          const key=prefix+identity(task);
          let track=tracks.get(key);
          if (!track) track={values:new Float32Array(16*width),since:index};
          const n=index-track.since;
          if (n*width===track.values.length && n<capacity) {
            const larger=new Float32Array(Math.min(capacity,n*2)*width);
            larger.set(track.values);
            track.values=larger;
          }
          const offset=n%capacity*width;
          for (let j=0;j<width;j++) track.values[offset+j]=task[fields[j]] ?? NaN;
          next.set(key,track);
        }
      }
      tracks=next;
      index++;
    }
    /** @param {Process} task @param {boolean} grouped @param {Field} field @param {number} since */
    function points(task,grouped,field,since) {
      const track=tracks.get((grouped?'g':'p')+identity(task));
      const column=fields.indexOf(field);
      const result=[];
      if (track) for (let i=Math.max(track.since,index-capacity);i<index;i++) {
        const at=times[i%capacity];
        if (at>=since) result.push({at,value:track.values[(i-track.since)%capacity*width+column]});
      }
      return result;
    }
    return {record,points,clear(){tracks.clear();index=0;}};
  }
  const api={create,identity,fields};
  if (typeof module==='object') module.exports=api;
  else Object.assign(window,{SystemProcessHistory:api});
})();
