// Data only from the implementer. The independent tester supplies the reference
// function in the test module. Neither role sees the other's first answer.
import {isDeepStrictEqual} from 'node:util';

export function needsBoundaryCases(request,{moduleFile}) {
  return moduleFile.endsWith('.cjs') && /具名导出|命名导出/.test(request) &&
    /(?:安全整数|MAX_SAFE_INTEGER|整数溢出|大整数|整数精度)/i.test(request) &&
    /(?:超出|超过|上界|上限|接近|极大|溢出|MAX_SAFE_INTEGER|大整数|大数|精度)/i.test(request);
}

export function boundaryGuide(spec,files) {
  if(!spec.boundaries)return '';
  return [
    files.includes(spec.moduleFile) ?
      '另在文件块外提交 <TRIAD_INPUTS>JSON二维数组</TRIAD_INPUTS>。给出 5 到 10 组不同的合法完整实参，每组是一个数组。只给输入，不能给答案或代码。选取最容易让错误算法露馅的非对称组合，含数量级悬殊、近似平局、相邻的大数、极小值、零。至少一个数接近安全整数上界（大于 2 的 52 次方）。用十进制整数，嵌套数组至多 12 个元素。':'',
    files.includes(spec.testFile) ?
      '在测试文件顶层必须定义 function triadReference(...实参)，签名与被测函数相同。用精确整数与简单直接的独立算法覆盖合法、非法和边界，不调用被测实现。平台会自动追加差分测试并调用这个函数，输入来自另一份独立设计及其邻近值。你自己的测试也须覆盖有符号零、极大与极小混合的精度风险、接近相等但结果应不同的数字，不能只拿一堆小数值做随机。':''
  ].filter(Boolean).join('\n');
}

// This pure helper is copied into each delivered test file to keep it standalone.
function expandBoundaries(seeds) {
  const rows = new Map();
  const add = args => {
    const key = JSON.stringify(args, (_, x) => Object.is(x, -0) ? JSON.rawJSON('-0') : x);
    if (rows.size < 512) rows.set(key, args);
  };
  seeds.forEach(add);
  // 交叉组合已出现的量级。用相邻大数检验舍入、排序和平局。
  for (const args of seeds) {
    const list = args.findIndex(a => Array.isArray(a) && a.length >= 3 &&
      a.every(Number.isSafeInteger) && a.some(x => x > 2 ** 52));
    if (list < 0) continue;
    const high = Math.max(...args[list]);
    const values = args[list].map((_, i) => high - i);
    // 相邻项、全平局和单个离群项能走到不同的舍入和比较分支。
    const cluster = Array(Math.min(12, values.length * 2)).fill(high);
    const vectors = [values, values.toReversed(), cluster,
      cluster.with(0, high - 1), cluster.with(-1, high - 1)];
    for (const vector of vectors) {
      for (const [i, v] of args.entries()) {
        if (!Number.isSafeInteger(v)) continue;
        for (let k = 1; k <= Math.min(8, vector.length); k++) {
          add(args.with(list, vector).with(i, k));
        }
      }
    }
  }
  // 逐个改变整数，保留数组形状与参数个数。
  for (const args of seeds) {
    for (const [pos, arg] of args.entries()) {
      const replace = v => add(args.with(pos, v));
      const vary = (n, commit) => {
        if (!Number.isSafeInteger(n)) return;
        if (n !== 0 && Number.isSafeInteger(n - 1)) commit(n - 1);
        if (Number.isSafeInteger(n + 1)) commit(n + 1);
        if (n === 0) commit(-0);
      };
      if (Array.isArray(arg)) {
        replace(arg.toReversed());
        if (arg.length > 1) replace([...arg.slice(1), arg[0]]);
        arg.forEach((n, i) => vary(n, x => replace(arg.with(i, x))));
      } else vary(arg, replace);
    }
  }
  return [...rows.values()];
}

function checkOwnSlots(seeds, subject, assert) {
  for (const args of seeds) {
    const index = args.findIndex(a => Array.isArray(a) && a.length);
    if (index < 0) continue;
    const input = structuredClone(args);
    const list = input[index];
    const inherited = Object.create(Array.prototype);
    Object.defineProperty(inherited, 0, {value: list[0]});
    delete list[0];
    Object.setPrototypeOf(list, inherited);
    assert.strictEqual(subject(...input), null, '继承属性不能代替自有元素');
  }
}

const json=value=>JSON.stringify(value,(_,v)=>Object.is(v,-0)?JSON.rawJSON('-0'):v);
export function boundarySuite(spec,rawText) {
  const tags=rawText.match(/<\/?TRIAD_INPUTS>/g);
  const raw=rawText.match(/<TRIAD_INPUTS>([\s\S]*?)<\/TRIAD_INPUTS>/)?.[1];
  if(tags?.length!==2 || !raw || raw.length>6000)throw Error('缺少唯一有效的边界输入组');
  let seeds;
  try {seeds=JSON.parse(raw)} catch {throw Error('边界输入必须为 JSON 数据');}
  const simple=v=>typeof v==='boolean' || v===null || typeof v==='string' && v.length<=100 || Number.isSafeInteger(v);
  const valid=v=>simple(v) || Array.isArray(v) && v.length<=12 && v.every(simple);
  if(!Array.isArray(seeds) || seeds.length<5 || seeds.length>10 ||
     seeds.some((s,i)=>!Array.isArray(s) || s.length!==spec.arity || !s.every(valid) ||
       seeds.slice(0,i).some(t=>isDeepStrictEqual(t,s))) ||
     !seeds.flat(2).some(x=>Number.isSafeInteger(x) && Math.abs(x)>2**52))
    throw Error('边界输入需 5 至 10 组不同的完整参数，至少有一组接近安全整数上界');
  const rows=expandBoundaries(seeds);
  const label='整数边界差分 · '+rows.length+' 组';
  const modulePath=JSON.stringify('./'+spec.moduleFile);
  const fn=JSON.stringify(spec.fn);
  // Only validated arrays of JSON primitives are emitted, never executable text
  // from the implementation author. The helper source belongs to the platform.
  const indent=f=>'  '+f.toString().replaceAll('\n','\n  ').replaceAll('  \n','\n');
  const source=[
    '',"// 平台将独立边界输入与测试文件内的参考算法组合。可在本地复跑。",
    ";require('node:test')("+JSON.stringify(label)+", () => {",
    "  const assert = require('node:assert/strict');",
    "  const subject = require("+modulePath+")["+fn+"];",
    "  const seeds = [",...seeds.map(args=>'    '+json(args)+','),"  ];",'',
    indent(expandBoundaries),'',
    ...(spec.ownSlots ? [indent(checkOwnSlots),'  checkOwnSlots(seeds, subject, assert);',''] : []),
    "  for (const args of expandBoundaries(seeds)) {",
    "    const expected = triadReference(...structuredClone(args));",
    "    const input = structuredClone(args);",
    "    const actual = subject(...input);",
    "    assert.deepStrictEqual(actual, expected, '输入 ' + JSON.stringify(args));",
    ...(spec.preserveInput ? ["    assert.deepStrictEqual(input, args, '函数修改了输入');"] : []),
    "  }",
    "});",''
  ].join('\n');
  return {source,inputs:seeds.length,count:rows.length,label};
}
