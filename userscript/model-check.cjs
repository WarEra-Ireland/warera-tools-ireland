// For extension/build.sh: prints the figure of the self-check's plan
// (userscript/src/model-check.js) as the employee model makes it in Node,
// which the built script keeps to hold its model worker's plan against.
const loadModel = require('../wasm/node.cjs');
const ModelCheck = require('./src/model-check.js');

(async () => {
  const model = loadModel();
  await model.ready;
  const plan = require('../js/employee-planner.js').recommend(ModelCheck.roster(), {});
  if (!plan.valid) throw Error(`The self-check's roster cannot be planned: ${(plan.errors || []).join(' ')}`);
  if (process.argv[2] === '--plan') console.log(JSON.stringify(plan, null, 1));
  else console.log(ModelCheck.figure(plan));
})().catch(error => {
  console.error(error);
  process.exit(1);
});
