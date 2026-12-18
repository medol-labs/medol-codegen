module.exports = ({optional, environment}) => {
    optional('operations.config.json');
    for (const name of ['common', environment, environment + '.private']) {
        optional('operations/config/' + name + '.yml');
    }
};
