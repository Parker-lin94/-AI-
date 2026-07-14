// DB 分派器 - 根据环境变量选择数据库后端
if (process.env.DB_LOCAL === 'true') {
  module.exports = require('./db-local');
} else {
  module.exports = require('./db-mysql');
}
