module.exports = ({optional, required, settings, readJson}) => {
    for (const name of ['simulation.config.json', 'simulation/simulation.config.json']) {
        if (!optional(name)) continue;
        if (settings.mode === 'drafts') return;
        const {journey} = readJson(name);
        if (!journey) return;
        required(journey.bundle);
        for (const file of journey.contracts) required(file);
        if (journey.preparation) required(journey.preparation);
        return;
    }
};
