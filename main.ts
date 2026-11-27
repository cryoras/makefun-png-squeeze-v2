import * as fs from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';

// PNG transport and sample conversion are deliberately separate from compression.
const channels = {0:1, 2:3, 3:1, 4:2, 6:4};
const signature = Buffer.from([137,80,78,71,13,10,26,10]);
const crcLookup = Uint32Array.from({length:256}, (_, x) => {
  for (let b=0;b<8;b++) x = (x>>>1) ^ ((x&1) ? 0xedb88320 : 0);
  return x>>>0;
});
function checksum(buf) {
  let state=0xffffffff;
  for (const byte of buf) state=(state>>>8)^crcLookup[(state^byte)&255];
  return (state^0xffffffff)>>>0;
}
function packet(tag, payload) {
  const buf=Buffer.alloc(payload.length+12);
  buf.writeUInt32BE(payload.length); buf.write(tag,4); buf.set(payload,8);
  buf.writeUInt32BE(checksum(buf.subarray(4,-4)),buf.length-4);
  return buf;
}
function predict(left, above, diagonal) {
  const x=Math.abs(above-diagonal), y=Math.abs(left-diagonal), z=Math.abs(left+above-2*diagonal);
  return x<=y && x<=z ? left : y<=z ? above : diagonal;
}
function unpack(file) {
  if (!file.subarray(0,8).equals(signature)) throw Error('PNG signature');
  let header, palette, alpha; const compressed=[];
  for (let p=8;p<file.length;) {
    const size=file.readUInt32BE(p), tag=file.toString('ascii',p+4,p+8), body=file.subarray(p+8,p+8+size);
    if (checksum(file.subarray(p+4,p+8+size))!==file.readUInt32BE(p+8+size)) throw Error('CRC');
    if(tag==='IHDR') header=body;
    if(tag==='PLTE') palette=body;
    if(tag==='tRNS') alpha=body;
    if(tag==='IDAT') compressed.push(body);
    p+=size+12;
  }
  const w=header.readUInt32BE(0), h=header.readUInt32BE(4), ct=header[9], step=channels[ct];
  if(w!==1280 || h!==720 || header[8]!==8 || header[12]!==0 || !step) throw Error('Unsupported header');
  const raw=inflateSync(Buffer.concat(compressed)), stride=w*step, samples=Buffer.alloc(stride*h);
  if(raw.length!==(stride+1)*h) throw Error('Sample count');
  for(let row=0;row<h;row++) {
    const f=raw[row*(stride+1)];
    if(f>4) throw Error('Filter');
    for(let x=0;x<stride;x++) {
      const p=row*stride+x, a=x>=step?samples[p-step]:0, b=row?samples[p-stride]:0, c=row&&x>=step?samples[p-stride-step]:0;
      samples[p]=raw[row*(stride+1)+x+1]+(f===0?0:f===1?a:f===2?b:f===3?(a+b)>>>1:predict(a,b,c));
    }
  }
  const pixels=Buffer.alloc(w*h*4);
  for(let i=0,s=0;i<pixels.length;i+=4,s+=step) {
    if(ct===3) {
      const k=samples[s];
      if(!palette || k*3+2>=palette.length) throw Error('Palette index');
      pixels[i]=palette[k*3]; pixels[i+1]=palette[k*3+1]; pixels[i+2]=palette[k*3+2]; pixels[i+3]=alpha&&k<alpha.length?alpha[k]:255;
    } else {
      pixels[i]=samples[s]; pixels[i+1]=step<3?samples[s]:samples[s+1]; pixels[i+2]=step<3?samples[s]:samples[s+2];
      pixels[i+3]=ct===4?samples[s+1]:ct===6?samples[s+3]:255;
      if(alpha && (ct===0?samples[s]===alpha.readUInt16BE(0):ct===2&&samples[s]===alpha.readUInt16BE(0)&&samples[s+1]===alpha.readUInt16BE(2)&&samples[s+2]===alpha.readUInt16BE(4))) pixels[i+3]=0;
    }
  }
  return {w,h,pixels};
}

function representations(pixels) {
  let solid=true, monochrome=true, overflowing=false;
  const histogram=new Map(), words=new Uint32Array(pixels.buffer,pixels.byteOffset,pixels.length/4);
  for(let k=0;k<words.length;k++) {
    const p=k*4;
    solid &&= pixels[p+3]===255;
    monochrome &&= pixels[p]===pixels[p+1] && pixels[p]===pixels[p+2];
    if(!overflowing) {
      histogram.set(words[k],(histogram.get(words[k])??0)+1);
      if(histogram.size>256) overflowing=true;
    }
  }
  const variants=[];
  if(!overflowing) {
    const colours=Array.from(histogram,([word,count])=>({word,count,c:Array.from(new Uint8Array(Uint32Array.of(word).buffer))}));
    for(const luminous of [false,true]) {
      const sorted=colours.slice().sort((a,b)=> {
        const ta=a.c[3]===255, tb=b.c[3]===255;
        return Number(ta)-Number(tb) || (!ta?a.c[3]-b.c[3]:0) || (luminous ? (299*(a.c[0]-b.c[0])+587*(a.c[1]-b.c[1])+114*(a.c[2]-b.c[2])) : b.count-a.count) || a.word-b.word;
      });
      const lookup=new Map(), pl=Buffer.alloc(sorted.length*3); let last=0;
      sorted.forEach((v,k)=>{lookup.set(v.word,k); pl.set(v.c.slice(0,3),k*3); if(v.c[3]!==255) last=k+1;});
      const tr=last?Buffer.from(sorted.slice(0,last).map(v=>v.c[3])):null;
      const data=Buffer.alloc(words.length);
      for(let k=0;k<words.length;k++) data[k]=lookup.get(words[k]);
      variants.push({ct:3,step:1,data,pl,tr,choices:luminous?[0,'minsum','brute']:[0]});
    }
    if(!monochrome) return variants;
  }
  let key=null, usable=!solid;
  const value=p=>monochrome?pixels[p]:(pixels[p]<<16)|(pixels[p+1]<<8)|pixels[p+2];
  if(usable) {
    for(let p=0;p<pixels.length;p+=4) if(pixels[p+3]!==255) {
      const v=value(p);
      if(pixels[p+3]!==0 || (key!==null && key!==v)) {usable=false;break;}
      key=v;
    }
    if(usable) for(let p=0;p<pixels.length;p+=4) if(pixels[p+3]===255 && value(p)===key) {usable=false;break;}
  }
  const ct=monochrome?(solid||usable?0:4):(solid||usable?2:6), step=channels[ct];
  let tr=null;
  if(usable) {tr=Buffer.alloc(monochrome?2:6); if(monochrome) tr.writeUInt16BE(key); else {tr[1]=key>>>16;tr[3]=key>>>8;tr[5]=key;}}
  const data=Buffer.alloc(words.length*step);
  for(let k=0;k<words.length;k++) {
    data[k*step]=pixels[k*4];
    if(ct===4) data[k*step+1]=pixels[k*4+3];
    if(step>=3) {data[k*step+1]=pixels[k*4+1];data[k*step+2]=pixels[k*4+2];}
    if(ct===6) data[k*step+3]=pixels[k*4+3];
  }
  variants.push({ct,step,data,pl:null,tr,choices:[0,1,2,4,'minsum','pairs','brute']});
  return variants;
}

function filterBank(form,w,h) {
  const stride=w*form.step, bank=Array.from({length:5},()=>Buffer.alloc((stride+1)*h));
  for(let y=0;y<h;y++) {
    const offset=y*stride, dest=y*(stride+1);
    for(let f=0;f<5;f++) bank[f][dest]=f;
    for(let x=0;x<stride;x++) {
      const p=offset+x, a=x>=form.step?form.data[p-form.step]:0, b=y?form.data[p-stride]:0, c=y&&x>=form.step?form.data[p-stride-form.step]:0, v=form.data[p], at=dest+x+1;
      bank[0][at]=v; bank[1][at]=v-a; bank[2][at]=v-b;
      bank[3][at]=v-((a+b)>>>1); bank[4][at]=v-predict(a,b,c);
    }
  }
  return bank;
}
function chooseRows(form,w,h,choice,bank) {
  if(typeof choice==='number') return bank[choice];
  const stride=w*form.step, result=Buffer.alloc((stride+1)*h);
  const marks=new Int32Array(65536); let epoch=0;
  for(let y=0;y<h;y++) {
    const dest=y*(stride+1); let winner=0, least=Infinity;
    for(let f=0;f<5;f++) {
      const row=bank[f].subarray(dest,dest+stride+1); let metric=0; ++epoch;
      if(choice==='minsum') for(let x=1;x<=stride;x++) {const v=row[x];metric+=Math.min(v,256-v);}
      if(choice==='pairs') for(let x=2;x<=stride;x++) {const pair=(row[x-1]<<8)|row[x];if(marks[pair]!==epoch){marks[pair]=epoch;metric++;}}
      if(choice==='brute') metric=deflateSync(row,{level:4,memLevel:9,...(dest?{dictionary:result.subarray(Math.max(0,dest-32768),dest)}:{})}).length;
      if(metric<least) {least=metric;winner=f;}
    }
    result.set(bank[winner].subarray(dest,dest+stride+1),dest);
  }
  return result;
}
function screenImage(image) {
  let selected=null;
  for(const form of representations(image.pixels)) {
    const bank=filterBank(form,image.w,image.h);
    for(const choice of form.choices) {
      const filtered=chooseRows(form,image.w,image.h,choice,bank);
      const weight=deflateSync(filtered,{level:6,memLevel:8}).length+(form.pl?form.pl.length+12:0)+(form.tr?form.tr.length+12:0);
      if(!selected || weight<selected.weight) selected={form,filtered,weight};
    }
  }
  return selected;
}

// DEFLATE's canonical tables. A length is represented by its symbol and
// optional low bits; distances use the analogous second alphabet.
const lenStart=[3,4,5,6,7,8,9,10,11,13,15,17,19,23,27,31,35,43,51,59,67,83,99,115,131,163,195,227,258];
const lenBits=[0,0,0,0,0,0,0,0,1,1,1,1,2,2,2,2,3,3,3,3,4,4,4,4,5,5,5,5,0];
const distStart=[1,2,3,4,5,7,9,13,17,25,33,49,65,97,129,193,257,385,513,769,1025,1537,2049,3073,4097,6145,8193,12289,16385,24577];
const distBits=distStart.map((_,i)=>i<4?0:(i>>1)-1);
const lenCode=new Uint16Array(259), distCode=new Uint8Array(32769);
for(let i=0;i<29;i++) for(let n=lenStart[i];n<=(i===28?258:lenStart[i+1]-1);n++) lenCode[n]=257+i;
for(let i=0;i<30;i++) for(let n=distStart[i];n<(distStart[i+1]??32769);n++) distCode[n]=i;

function huffman(freq, cap=15) {
  const leaves=[];
  for(let s=0;s<freq.length;s++) if(freq[s]) leaves.push({w:freq[s],s});
  for(let s=0;leaves.length<2;s++) if(!freq[s]) leaves.push({w:1,s});
  const cmp=(a,b)=>a.w-b.w||a.s-b.s;
  let forest=leaves.slice().sort(cmp);
  while(forest.length>1) {
    const a=forest.shift(),b=forest.shift(), node={w:a.w+b.w,s:Math.min(a.s,b.s),a,b};
    let j=0; while(j<forest.length&&cmp(forest[j],node)<=0) j++; forest.splice(j,0,node);
  }
  const counts=new Int32Array(cap+1);
  const walk=(n,d)=>n.a?(walk(n.a,d+1),walk(n.b,d+1)):(counts[Math.min(cap,d)]++,null);
  walk(forest[0],0);
  let kraft=0; for(let d=1;d<=cap;d++) kraft+=counts[d]*(1<<(cap-d));
  while(kraft>(1<<cap)) {
    let d=cap-1; while(d&&counts[d]===0)d--;
    if(!d||!counts[cap]) throw Error('Huffman overflow');
    counts[d]--; counts[d+1]+=2; counts[cap]--; kraft--;
  }
  leaves.sort(cmp); const lengths=new Uint8Array(freq.length); let at=0;
  for(let d=cap;d;d--) for(let k=0;k<counts[d];k++) lengths[leaves[at++].s]=d;
  return lengths;
}
function codesFor(lengths) {
  const count=new Uint16Array(16), next=new Uint16Array(16), result=new Uint16Array(lengths.length);
  for(const d of lengths) if(d) count[d]++;
  let code=0; for(let d=1;d<=15;d++){code=(code+count[d-1])<<1;next[d]=code;}
  for(let s=0;s<lengths.length;s++) {const d=lengths[s];if(!d)continue;let x=next[d]++, rev=0;for(let k=0;k<d;k++){rev=(rev<<1)|(x&1);x>>>=1;}result[s]=rev;}
  return result;
}
class BitSink {
  constructor(){this.buf=Buffer.alloc(4096);this.pos=0;this.bits=0;this.n=0;}
  write(v,n){this.bits|=(v<<this.n);this.n+=n;while(this.n>=8){if(this.pos===this.buf.length){const b=Buffer.alloc(this.buf.length*2);b.set(this.buf);this.buf=b;}this.buf[this.pos++]=this.bits&255;this.bits>>>=8;this.n-=8;}}
  code(symbol,lens,codes){this.write(codes[symbol],lens[symbol]);}
  done(){if(this.n)this.write(0,8-this.n);return this.buf.subarray(0,this.pos);}
}

function chains(bytes, words, from, to, links) {
  const offsets=new Uint32Array(to-from+1), found=[];
  for(let p=from;p<to;p++) {
    offsets[p-from]=found.length; const max=Math.min(258,to-p); let longest=2, q=links[p], depth=0;
    while(q>=0&&p-q<=32768&&depth++<64&&longest<max) {
      if(bytes[q+longest]===bytes[p+longest]&&bytes[q]===bytes[p]&&bytes[q+1]===bytes[p+1]&&bytes[q+2]===bytes[p+2]) {
        let n=3; while(n+4<=max&&words[q+n]===words[p+n])n+=4;
        while(n<max&&bytes[q+n]===bytes[p+n])n++;
        if(n>longest){found.push((n<<16)|(p-q-1));longest=n;}
      }
      q=links[q];
    }
  }
  offsets[to-from]=found.length; return {offsets, matches:Uint32Array.from(found)};
}
function parseBlock(bytes, begin, end, map, llCost, ddCost) {
  const n=end-begin, best=new Float64Array(n+1), take=new Uint16Array(n), backDist=new Uint16Array(n), spans=Array.from({length:6},()=>new Uint32Array(n+1));
  best[n]=0; for(let level=0;level<6;level++) spans[level][n]=n;
  for(let i=n-1;i>=0;i--) {
    let score=(llCost[bytes[begin+i]]||15)+best[i+1], amount=1, distance=0;
    const lo=map.offsets[i], hi=map.offsets[i+1];
    for(let k=lo;k<hi;k++) {
      const packed=map.matches[k], limit=packed>>>16, dist=(packed&65535)+1, ds=distCode[dist];
      for(let bucket=0;bucket<29;bucket++) {
        const first=Math.max(3,lenStart[bucket]), last=Math.min(limit,bucket===28?258:lenStart[bucket+1]-1);
        if(first>last) break;
        const width=last-first+1, level=31-Math.clz32(width), span=1<<level;
        const left=spans[level][i+first], right=spans[level][i+last-span+1], at=best[left]<=best[right]?left:right;
        const v=best[at]+(llCost[257+bucket]||15)+lenBits[bucket]+(ddCost[ds]||15)+distBits[ds];
        if(v<score){score=v;amount=at-i;distance=dist;}
      }
    }
    best[i]=score;take[i]=amount;backDist[i]=distance;spans[0][i]=i;
    for(let level=1;level<6&&i+(1<<level)<=n;level++){const a=spans[level-1][i],b=spans[level-1][i+(1<<(level-1))];spans[level][i]=best[a]<=best[b]?a:b;}
  }
  const tokens=[], lf=new Uint32Array(286), df=new Uint32Array(30);
  for(let i=0;i<n;){const size=take[i];if(size===1){tokens.push(bytes[begin+i]);lf[bytes[begin+i]]++;}else{const d=backDist[i];tokens.push(0x40000000|(size<<16)|(d-1));lf[lenCode[size]]++;df[distCode[d]]++;}i+=size;}
  lf[256]++; return {tokens,lit:huffman(lf),dist:huffman(df)};
}
function emitTree(out, parsed, final) {
  const L=parsed.lit,D=parsed.dist; let nl=L.length,nd=D.length;
  while(nl>257&&!L[nl-1])nl--;while(nd>1&&!D[nd-1])nd--;
  const sequence=[], cf=new Uint32Array(19), joined=[...L.slice(0,nl),...D.slice(0,nd)];
  for(let p=0;p<joined.length;){const val=joined[p];let run=1;while(p+run<joined.length&&joined[p+run]===val)run++;p+=run;
    if(val===0){while(run>=11){const n=Math.min(138,run);sequence.push([18,n-11,7]);cf[18]++;run-=n;}if(run>=3){sequence.push([17,run-3,3]);cf[17]++;run=0;}}
    else {sequence.push([val,0,0]);cf[val]++;run--;while(run>=3){const n=Math.min(6,run);sequence.push([16,n-3,2]);cf[16]++;run-=n;}}
    while(run-->0){sequence.push([val,0,0]);cf[val]++;}
  }
  const CL=huffman(cf,7), CC=codesFor(CL), LC=codesFor(L), DC=codesFor(D), order=[16,17,18,0,8,7,9,6,10,5,11,4,12,3,13,2,14,1,15]; let nc=19;
  while(nc>4&&!CL[order[nc-1]])nc--;
  out.write(final?1:0,1);out.write(2,2);out.write(nl-257,5);out.write(nd-1,5);out.write(nc-4,4);for(let i=0;i<nc;i++)out.write(CL[order[i]],3);
  for(const [s,v,b] of sequence){out.code(s,CL,CC);if(b)out.write(v,b);}
  for(const token of parsed.tokens){if(token<256)out.code(token,L,LC);else{const size=(token>>>16)&511,d=(token&65535)+1,ls=lenCode[size],ds=distCode[d];out.code(ls,L,LC);out.write(size-lenStart[ls-257],lenBits[ls-257]);out.code(ds,D,DC);out.write(d-distStart[ds],distBits[ds]);}}
  out.code(256,L,LC);
}
function customZlib(raw) {
  // Cache the four-byte window at every offset, including unaligned matches.
  const words=new Uint32Array(raw.length);
  for(let p=0;p+3<raw.length;p++) words[p]=raw[p]|(raw[p+1]<<8)|(raw[p+2]<<16)|(raw[p+3]<<24);
  const links=new Int32Array(raw.length),head=new Int32Array(65536);links.fill(-1);head.fill(-1);
  for(let p=0;p+2<raw.length;p++){const h=((raw[p]*251+raw[p+1])*251+raw[p+2])&65535;links[p]=head[h];head[h]=p;}
  const sink=new BitSink(), size=192*1024;
  for(let start=0;start<raw.length||start===0;start+=size){const end=Math.min(raw.length,start+size), frontier=chains(raw,words,start,end,links), lf=new Uint32Array(286),df=new Uint32Array(30);
    for(let i=0;i<end-start;){const hi=frontier.offsets[i+1],lo=frontier.offsets[i], packed=hi>lo?frontier.matches[hi-1]:0,n=packed>>>16;if(n>=3){lf[lenCode[n]]++;df[distCode[(packed&65535)+1]]++;i+=n;}else{lf[raw[start+i]]++;i++;}}
    lf[256]++;const parsed=parseBlock(raw,start,end,frontier,huffman(lf),huffman(df));emitTree(sink,parsed,end===raw.length);
  }
  let a=1,b=0;for(let p=0;p<raw.length;){const stop=Math.min(raw.length,p+5552);for(;p<stop;p++){a+=raw[p];b+=a;}a%=65521;b%=65521;}
  const tail=Buffer.alloc(4);tail.writeUInt32BE(((b<<16)|a)>>>0);return Buffer.concat([Buffer.from([0x78,0x9c]),sink.done(),tail]);
}

function makePng(image, chosen, id) {
  const stock=deflateSync(chosen.filtered,{level:9,memLevel:9}), extra=chosen.form.pl?chosen.form.pl.length+12:0;
  let alternative=null, failure=null;
  try {alternative=customZlib(chosen.filtered);if(!inflateSync(alternative).equals(chosen.filtered))throw Error('round-trip');}catch(e){failure=String(e.message);}
  const stream=alternative&&alternative.length<=stock.length?alternative:stock;
  console.error(JSON.stringify({id,zlib9:stock.length,custom:alternative?alternative.length:null,saved:stock.length-stream.length,failure}));
  const ih=Buffer.alloc(13);ih.writeUInt32BE(image.w,0);ih.writeUInt32BE(image.h,4);ih[8]=8;ih[9]=chosen.form.ct;
  const pieces=[signature,packet('IHDR',ih)];if(chosen.form.pl)pieces.push(packet('PLTE',chosen.form.pl));if(chosen.form.tr)pieces.push(packet('tRNS',chosen.form.tr));pieces.push(packet('IDAT',stream),packet('IEND',Buffer.alloc(0)));return Buffer.concat(pieces);
}

const source=process.env.MAKEFUN_INPUT_DIR??'/input', target=process.env.MAKEFUN_OUTPUT_DIR??'/output';
for(const dir of fs.readdirSync(source,{withFileTypes:true}).filter(x=>x.isDirectory()).sort((a,b)=>a.name.localeCompare(b.name))){const image=unpack(fs.readFileSync(join(source,dir.name,'image.png'))), chosen=screenImage(image), out=makePng(image,chosen,dir.name);const folder=join(target,dir.name);fs.mkdirSync(folder,{recursive:true});fs.writeFileSync(join(folder,'image.png'),out);}
