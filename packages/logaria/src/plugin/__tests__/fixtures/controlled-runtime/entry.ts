import { createLogger, setLoggerConfig } from 'logaria';

const logger = createLogger({ main: 'fixture' }).getLoggerByGroup('build');
logger.info('static info');
const message = 'dynamic info';
logger.info(message);
logger.success('visible');

try {
  setLoggerConfig({ levels: [] });
} catch (error) {
  if (!(error instanceof Error) || !error.message.includes('controlled')) {
    throw error;
  }
  console.log('controlled');
}

console.log(
  JSON.stringify({
    __DOCS_ISLANDS_DEFAULT_LOGGER_CONTROLLED__:
      '__DOCS_ISLANDS_DEFAULT_LOGGER_CONFIG__',
  }),
);
