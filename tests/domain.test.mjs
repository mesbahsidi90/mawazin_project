import test from 'node:test';
import assert from 'node:assert/strict';
import {defaultSettings,validateRecord,validateSettings,dayKey,filterRecords,csvText,escapeHtml} from '../dist/domain.js';
const record={id:'test-1',timestamp:'2026-01-03T23:30:00Z',food:'chicken',stage:'surplus',reason:'overproduction',meal:'lunch',weight:3.25,source:'manual',note:'test'};
test('cost calculated from validated price, not submitted cost',()=>{
  const r=validateRecord({...record,cost:1,unitCost:1});assert.equal(r.cost,2015);assert.equal(r.unitCost,620);
});
test('reject non-finite, zero, oversized, invalid enum and future data',()=>{
  for(const bad of [{weight:NaN},{weight:Infinity},{weight:0},{weight:21},{food:'__proto__'},{source:'operator'},{timestamp:'bad'},{timestamp:'2999-01-01'},{id:'x<script>'}]) assert.throws(()=>validateRecord({...record,...bad}));
});
test('Algeria day boundary and inclusive date filtering',()=>{
  assert.equal(dayKey(record.timestamp),'2026-01-04');
  assert.equal(filterRecords([record],{start:'2026-01-04',end:'2026-01-04',source:'manual'}).length,1);
  assert.equal(filterRecords([record],{source:'simulator'}).length,0);
});
test('settings validate prices and preserve zeros',()=>{
  assert.equal(validateSettings({...defaultSettings,dailyTarget:0}).dailyTarget,0);
  assert.throws(()=>validateSettings({...defaultSettings,unitPrices:{rice:-1}}));
});
test('CSV formula protection, escaping and UTF-8 BOM',()=>{
  const value=csvText([['=SUM(A1)','a"b','مرحبا','@evil']]);
  assert.ok(value.startsWith('\ufeff'));assert.ok(value.includes("'=SUM(A1)"));assert.ok(value.includes('a""b'));assert.ok(value.includes("'@evil"));
  assert.equal(escapeHtml('<script>'),'&lt;script&gt;');
});

test('service metrics use matching meals and exclude simulator and uncovered waste',async()=>{
 const {serviceMetrics,validateService}=await import('../dist/domain.js');
 const totals=[{date:'2026-01-04',meal:'lunch',meals:100,productionKg:50}];
 const r={...record,meal:'lunch',weight:5,source:'manual'};
 const m=serviceMetrics([r,{...r,source:'simulator',weight:99},{...r,meal:'dinner',weight:99}],totals);
 assert.equal(m.gramsPerMeal,50);assert.equal(m.wastePercent,10);assert.equal(m.excluded,1);
 assert.equal(serviceMetrics([r],[{...totals[0],meals:0,productionKg:0}]).gramsPerMeal,null);
 assert.throws(()=>validateService({...totals[0],date:'2026-02-30',revision:0}));
});

test('scale is a measured source alongside manual; simulator is not', async () => {
  const {validateRecord,filterRecords,serviceMetrics,MEASURED_SOURCES}=await import('../dist/domain.js');
  assert.deepEqual(MEASURED_SOURCES,['manual','scale']);
  assert.equal(validateRecord({...record,source:'scale'}).source,'scale');
  const rows=[record,{...record,id:'s',source:'scale'},{...record,id:'x',source:'simulator'}];
  assert.deepEqual(filterRecords(rows,{source:'measured'}).map(r=>r.id),['test-1','s']);
  assert.deepEqual(filterRecords(rows,{source:'scale'}).map(r=>r.id),['s']);
  assert.equal(filterRecords(rows,{source:''}).length,3);
  const totals=[{date:'2026-01-04',meal:'lunch',meals:10,productionKg:100,revision:1}];
  assert.equal(serviceMetrics(rows,totals).waste,6.5);
});
test('scale id is validated and kept only for scale readings', async () => {
  const {validateRecord}=await import('../dist/domain.js');
  assert.equal(validateRecord({...record,source:'scale',scaleId:'Mawazin-A1B2'}).scaleId,'Mawazin-A1B2');
  assert.equal(validateRecord({...record,source:'scale'}).scaleId,null);
  assert.equal(validateRecord({...record,source:'manual',scaleId:'Mawazin-A1B2'}).scaleId,null);
  for(const bad of ['', 'has space', 'x'.repeat(33), '<b>', 42]) assert.throws(()=>validateRecord({...record,source:'scale',scaleId:bad}),/الميزان/);
});
