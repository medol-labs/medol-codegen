const operationsInputs = require('../../operations/app/project-inputs');

module.exports = context => {
    if (context.settings.mode === 'requirements') return;
    operationsInputs(context);
    const {settings, required} = context;
    required(settings.docsInput ?? settings.input);
    required(settings.medolDocs);
    required(settings.wordTemplate ?? settings.word?.template);
};
