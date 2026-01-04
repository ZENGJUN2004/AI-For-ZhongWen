const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const AdmZip = require('adm-zip');
const { v4: uuidv4 } = require('uuid');
const sqlite3 = require('sqlite3');
const { open } = require('sqlite');
const session = require('express-session'); // 新增
const crypto = require('crypto'); // 用于密码哈希
const pdfParse = require('pdf-parse');
const mammoth = require('mammoth');
const { createWorker } = require('tesseract.js');

const app = express();
const PORT = 3000;
const DEPLOY_DIR = path.join(__dirname, 'deployed_tools');
const KB_DIR = path.join(__dirname, 'knowledge_base');

// 中间件
app.use(express.json());
app.use(express.static(__dirname));
app.use('/tools', express.static(DEPLOY_DIR));
app.use('/kb', express.static(KB_DIR));
app.use(session({
    secret: 'ai-platform-secret',
    resave: false,
    saveUninitialized: true,
    cookie: { maxAge: 24 * 60 * 60 * 1000 } // 登录有效期1天
}));

let db;
(async () => {
    db = await open({ filename: path.join(__dirname, 'database.db'), driver: sqlite3.Database });
    // 创建工具表（扩展字段）
    await db.exec(`CREATE TABLE IF NOT EXISTS tools (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        title TEXT,
        category TEXT,
        subject_2nd_level TEXT DEFAULT '',
        course TEXT DEFAULT '',
        research_field TEXT DEFAULT '',
        url TEXT,
        hot INTEGER DEFAULT 0,
        author TEXT,
        description TEXT DEFAULT '',
        cover TEXT DEFAULT '',
        downloads INTEGER DEFAULT 0,
        rating REAL DEFAULT 0,
        rating_count INTEGER DEFAULT 0
    )`);
    
    // 添加缺少的列（如果不存在）
    // SQLite不支持IF NOT EXISTS子句，所以使用try-catch来忽略已存在的列错误
    try {
        await db.exec(`ALTER TABLE tools ADD COLUMN subject_2nd_level TEXT DEFAULT ''`);
    } catch (err) {
        console.log('列 subject_2nd_level 已存在或添加失败：', err.message);
    }
    
    try {
        await db.exec(`ALTER TABLE tools ADD COLUMN course TEXT DEFAULT ''`);
    } catch (err) {
        console.log('列 course 已存在或添加失败：', err.message);
    }
    
    try {
        await db.exec(`ALTER TABLE tools ADD COLUMN research_field TEXT DEFAULT ''`);
    } catch (err) {
        console.log('列 research_field 已存在或添加失败：', err.message);
    }
    
    try {
        await db.exec(`ALTER TABLE tools ADD COLUMN description TEXT DEFAULT ''`);
    } catch (err) {
        console.log('列 description 已存在或添加失败：', err.message);
    }
    
    try {
        await db.exec(`ALTER TABLE tools ADD COLUMN cover TEXT DEFAULT ''`);
    } catch (err) {
        console.log('列 cover 已存在或添加失败：', err.message);
    }
    
    try {
        await db.exec(`ALTER TABLE tools ADD COLUMN downloads INTEGER DEFAULT 0`);
    } catch (err) {
        console.log('列 downloads 已存在或添加失败：', err.message);
    }
    
    try {
        await db.exec(`ALTER TABLE tools ADD COLUMN rating REAL DEFAULT 0`);
    } catch (err) {
        console.log('列 rating 已存在或添加失败：', err.message);
    }
    
    try {
        await db.exec(`ALTER TABLE tools ADD COLUMN rating_count INTEGER DEFAULT 0`);
    } catch (err) {
        console.log('列 rating_count 已存在或添加失败：', err.message);
    }
    
    // 为用户表添加点数字段
    try {
        await db.exec(`ALTER TABLE users ADD COLUMN points INTEGER DEFAULT 0`);
    } catch (err) {
        console.log('列 points 已存在或添加失败：', err.message);
    }
    
    // 创建用户表
    await db.exec(`CREATE TABLE IF NOT EXISTS users (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT UNIQUE, password TEXT, role TEXT DEFAULT 'user', points INTEGER DEFAULT 0)`);
    // 创建API密钥表
    await db.exec(`CREATE TABLE IF NOT EXISTS user_api_keys (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER, api_key TEXT, FOREIGN KEY(user_id) REFERENCES users(id))`);
    // 创建评分表
    await db.exec(`CREATE TABLE IF NOT EXISTS tool_ratings (id INTEGER PRIMARY KEY AUTOINCREMENT, tool_id INTEGER, user_id INTEGER, rating INTEGER, FOREIGN KEY(tool_id) REFERENCES tools(id), FOREIGN KEY(user_id) REFERENCES users(id), UNIQUE(tool_id, user_id))`);
    // 创建下载记录表
    await db.exec(`CREATE TABLE IF NOT EXISTS tool_downloads (id INTEGER PRIMARY KEY AUTOINCREMENT, tool_id INTEGER, user_id INTEGER, download_time DATETIME DEFAULT CURRENT_TIMESTAMP, FOREIGN KEY(tool_id) REFERENCES tools(id), FOREIGN KEY(user_id) REFERENCES users(id))`);
    
    // 创建知识库相关表
    await db.exec(`CREATE TABLE IF NOT EXISTS knowledge_bases (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT,
        description TEXT,
        user_id INTEGER,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY(user_id) REFERENCES users(id)
    )`);
    
    await db.exec(`CREATE TABLE IF NOT EXISTS knowledge_files (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        kb_id INTEGER,
        filename TEXT,
        original_name TEXT,
        file_path TEXT,
        file_size INTEGER,
        file_type TEXT,
        status TEXT DEFAULT 'uploaded',
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY(kb_id) REFERENCES knowledge_bases(id)
    )`);
    
    await db.exec(`CREATE TABLE IF NOT EXISTS knowledge_segments (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        file_id INTEGER,
        text TEXT,
        start_pos INTEGER,
        end_pos INTEGER,
        embedding_id INTEGER,
        FOREIGN KEY(file_id) REFERENCES knowledge_files(id)
    )`);
    
    await db.exec(`CREATE TABLE IF NOT EXISTS knowledge_embeddings (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        segment_id INTEGER,
        embedding TEXT,
        dimension INTEGER,
        FOREIGN KEY(segment_id) REFERENCES knowledge_segments(id)
    )`);
    
    // 创建对话历史表
    await db.exec(`CREATE TABLE IF NOT EXISTS knowledge_conversations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER,
        kb_id INTEGER,
        title TEXT DEFAULT '新对话',
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY(user_id) REFERENCES users(id),
        FOREIGN KEY(kb_id) REFERENCES knowledge_bases(id)
    )`);
    
    await db.exec(`CREATE TABLE IF NOT EXISTS knowledge_messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        conversation_id INTEGER,
        role TEXT,
        content TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY(conversation_id) REFERENCES knowledge_conversations(id)
    )`);
})();

// 密码哈希函数
const hashPassword = (password) => {
    return crypto.createHash('sha256').update(password).digest('hex');
};

// 验证密码
const verifyPassword = (password, hashedPassword) => {
    return hashPassword(password) === hashedPassword;
};

// --- 用户接口 ---

// 注册
app.post('/api/register', async (req, res) => {
    try {
        const { username, password } = req.body;
        if (!username || !password) {
            return res.status(400).json({ error: '用户名和密码不能为空' });
        }
        
        const hashedPassword = hashPassword(password);
        await db.run('INSERT INTO users (username, password) VALUES (?, ?)', [username, hashedPassword]);
        res.json({ success: true, message: '注册成功' });
    } catch (e) {
        if (e.code === 'SQLITE_CONSTRAINT') {
            res.status(400).json({ error: '用户名已存在' });
        } else {
            res.status(500).json({ error: '注册失败：' + e.message });
        }
    }
});

// 保存API密钥
app.post('/api/save-api-key', async (req, res) => {
    try {
        if (!req.session.user) {
            return res.status(403).json({ error: '请先登录' });
        }
        
        const { apiKey } = req.body;
        if (!apiKey) {
            return res.status(400).json({ error: 'API密钥不能为空' });
        }
        
        // 先删除旧密钥
        await db.run('DELETE FROM user_api_keys WHERE user_id = ?', [req.session.user.id]);
        // 保存新密钥
        await db.run('INSERT INTO user_api_keys (user_id, api_key) VALUES (?, ?)', [req.session.user.id, apiKey]);
        
        res.json({ success: true, message: 'API密钥保存成功' });
    } catch (e) {
        res.status(500).json({ error: '保存API密钥失败：' + e.message });
    }
});

// 获取API密钥
app.get('/api/get-api-key', async (req, res) => {
    try {
        if (!req.session.user) {
            return res.status(403).json({ error: '请先登录' });
        }
        
        const apiKey = await db.get('SELECT api_key FROM user_api_keys WHERE user_id = ?', [req.session.user.id]);
        res.json({ success: true, apiKey: apiKey ? apiKey.api_key : '' });
    } catch (e) {
        res.status(500).json({ error: '获取API密钥失败：' + e.message });
    }
});

// 登录
app.post('/api/login', async (req, res) => {
    try {
        const { username, password } = req.body;
        if (!username || !password) {
            return res.status(400).json({ error: '用户名和密码不能为空' });
        }
        
        const user = await db.get('SELECT * FROM users WHERE username = ?', [username]);
        if (user && verifyPassword(password, user.password)) {
            req.session.user = { id: user.id, username: user.username, role: user.role, points: user.points };
            res.json({ success: true, user: { username: user.username, points: user.points } });
        } else {
            res.status(401).json({ error: '用户名或密码错误' });
        }
    } catch (e) {
        res.status(500).json({ error: '登录失败：' + e.message });
    }
});

// 获取当前登录状态
app.get('/api/check-auth', async (req, res) => {
    if (req.session.user) {
        // 从数据库获取最新的用户信息，包括点数
        try {
            const user = await db.get('SELECT id, username, role, points FROM users WHERE id = ?', [req.session.user.id]);
            if (user) {
                // 更新session中的点数字段
                req.session.user.points = user.points;
                res.json({ loggedIn: true, user: user });
            } else {
                res.json({ loggedIn: false });
            }
        } catch (err) {
            console.error('获取用户信息失败：', err);
            res.json({ loggedIn: false });
        }
    } else {
        res.json({ loggedIn: false });
    }
});

// 退出登录
app.post('/api/logout', (req, res) => {
    req.session.destroy();
    res.json({ success: true });
});

// --- 部署接口 (增加权限检查) ---
// 支持上传 .zip 和 .html 文件
const upload = multer({
    dest: path.join(__dirname, 'uploads'),
    fileFilter: (req, file, cb) => {
        const ext = path.extname(file.originalname).toLowerCase();
        if (ext === '.zip' || ext === '.html') {
            cb(null, true);
        } else {
            return cb(new Error('仅支持上传 .zip 或 .html 格式的文件'));
        }
    }
});

// 确保上传目录存在
const uploadsDir = path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadsDir)) {
    fs.mkdirSync(uploadsDir, { recursive: true });
}

// 确保知识库目录存在
const kbUploadsDir = path.join(KB_DIR, 'uploads');
const kbProcessedDir = path.join(KB_DIR, 'processed');
if (!fs.existsSync(KB_DIR)) {
    fs.mkdirSync(KB_DIR, { recursive: true });
}
if (!fs.existsSync(kbUploadsDir)) {
    fs.mkdirSync(kbUploadsDir, { recursive: true });
}
if (!fs.existsSync(kbProcessedDir)) {
    fs.mkdirSync(kbProcessedDir, { recursive: true });
}

// 知识库文件上传配置
const kbStorage = multer.diskStorage({
    destination: (req, file, cb) => {
        cb(null, kbUploadsDir);
    },
    filename: (req, file, cb) => {
        cb(null, Date.now() + '-' + file.originalname);
    }
});

const kbUpload = multer({
    storage: kbStorage,
    fileFilter: (req, file, cb) => {
        const ext = path.extname(file.originalname).toLowerCase();
        if (ext === '.pdf' || ext === '.doc' || ext === '.docx' || ext === '.txt') {
            cb(null, true);
        } else {
            return cb(new Error('仅支持上传 .pdf, .doc, .docx 或 .txt 格式的文件'));
        }
    }
});

// 查找目录中第一个 HTML 文件
const findFirstHtmlFile = (dirPath) => {
    const files = fs.readdirSync(dirPath);
    for (const file of files) {
        const fullPath = path.join(dirPath, file);
        const stats = fs.statSync(fullPath);
        if (stats.isFile()) {
            if (path.extname(file).toLowerCase() === '.html') {
                return file;
            }
        } else if (stats.isDirectory()) {
            const htmlFile = findFirstHtmlFile(fullPath);
            if (htmlFile) {
                return path.join(file, htmlFile);
            }
        }
    }
    return null;
};

// 扩展上传功能，支持多文件上传（工具包 + 封面）
const deployStorage = multer.diskStorage({
    destination: (req, file, cb) => {
        cb(null, path.join(__dirname, 'uploads'));
    },
    filename: (req, file, cb) => {
        cb(null, Date.now() + '-' + file.originalname);
    }
});

const deployUpload = multer({
    storage: deployStorage,
    fileFilter: (req, file, cb) => {
        const ext = path.extname(file.originalname).toLowerCase();
        if (ext === '.zip' || ext === '.html' || ext === '.png' || ext === '.jpg' || ext === '.jpeg' || ext === '.gif') {
            cb(null, true);
        } else {
            return cb(new Error('仅支持上传 .zip, .html 或图片格式的文件'));
        }
    }
});

// 部署API - 使用try-catch捕获multer错误
app.post('/api/deploy', async (req, res) => {
    try {
        // 包装multer中间件，捕获可能的文件类型错误
        await new Promise((resolve, reject) => {
            deployUpload.fields([{ name: 'website_zip', maxCount: 1 }, { name: 'cover', maxCount: 1 }])(req, res, (err) => {
                if (err) {
                    reject(err);
                } else {
                    resolve();
                }
            });
        });
        
        // 权限检查：如果没有 Session，禁止上传
        if (!req.session.user) {
            return res.status(403).json({ error: '请先登录后再提交工具' });
        }

        const { title, description, subject_2nd_level, course, research_field } = req.body;
        if (!title) {
            return res.status(400).json({ error: '工具名称不能为空' });
        }
        
        // 使用subject_2nd_level作为分类，或提供默认值
        const category = subject_2nd_level || 'AI工具';

        const deployId = uuidv4();
        const deployPath = path.join(DEPLOY_DIR, deployId);
        if (!fs.existsSync(deployPath)) {
            fs.mkdirSync(deployPath, { recursive: true });
        }

        let htmlFileName = '';
        const websiteFile = req.files['website_zip'][0];
        const coverFile = req.files['cover'] ? req.files['cover'][0] : null;

        let coverUrl = '';
        if (coverFile) {
            const coverExt = path.extname(coverFile.originalname).toLowerCase();
            const coverName = `${deployId}${coverExt}`;
            const coverDest = path.join(DEPLOY_DIR, 'covers', coverName);
            if (!fs.existsSync(path.join(DEPLOY_DIR, 'covers'))) {
                fs.mkdirSync(path.join(DEPLOY_DIR, 'covers'), { recursive: true });
            }
            fs.copyFileSync(coverFile.path, coverDest);
            coverUrl = `/tools/covers/${coverName}`;
        }

        const fileExt = path.extname(websiteFile.originalname).toLowerCase();

        if (fileExt === '.zip') {
            // 处理 ZIP 文件
            const zip = new AdmZip(websiteFile.path);
            zip.extractAllTo(deployPath, true);

            // 查找第一个 HTML 文件
            htmlFileName = findFirstHtmlFile(deployPath);
            if (!htmlFileName) {
                // 如果不存在 HTML 文件，清理资源
                fs.rmSync(deployPath, { recursive: true, force: true });
                fs.unlinkSync(websiteFile.path);
                if (coverFile) fs.unlinkSync(coverFile.path);
                return res.status(400).json({ error: '压缩包中未找到 HTML 文件，请确保至少包含一个 HTML 文件' });
            }
        } else if (fileExt === '.html') {
            // 处理单个 HTML 文件
            htmlFileName = 'index.html';
            const targetPath = path.join(deployPath, htmlFileName);
            fs.copyFileSync(websiteFile.path, targetPath);
        }

        // 构建工具URL
        const toolUrl = `/tools/${deployId}/${htmlFileName}`;
        
        // 保存到数据库
        await db.run('INSERT INTO tools (title, category, subject_2nd_level, course, research_field, url, hot, author, description, cover) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', 
            [title, category, subject_2nd_level || '', course || '', research_field || '', toolUrl, Math.floor(Math.random()*100), req.session.user.username, description || '', coverUrl]);

        // 奖励用户10个使用点数
        await db.run('UPDATE users SET points = points + 10 WHERE id = ?', [req.session.user.id]);
        // 更新session中的点数
        req.session.user.points += 10;

        // 清理上传的文件
        fs.unlinkSync(websiteFile.path);
        if (coverFile) fs.unlinkSync(coverFile.path);

        res.json({ success: true, url: toolUrl, message: '部署成功，奖励10个使用点数' });
    } catch (err) {
        // 清理资源（如果有）
        if (req.files && req.files['website_zip'] && req.files['website_zip'][0] && fs.existsSync(req.files['website_zip'][0].path)) {
            fs.unlinkSync(req.files['website_zip'][0].path);
        }
        if (req.files && req.files['cover'] && req.files['cover'][0] && fs.existsSync(req.files['cover'][0].path)) {
            fs.unlinkSync(req.files['cover'][0].path);
        }
        
        // 返回格式化的错误响应
        console.error('部署失败：', err);
        
        // 检查错误类型并返回适当的错误信息
        let errorMsg = '部署失败：服务器内部错误';
        if (err.message === '仅支持上传 .zip, .html 或图片格式的文件') {
            errorMsg = '部署失败：仅支持上传 .zip, .html 或图片格式的文件';
        } else if (err.message.includes('Unexpected field')) {
            errorMsg = '部署失败：表单字段错误';
        } else if (err.message.includes('File too large')) {
            errorMsg = '部署失败：文件大小超过限制';
        }
        
        res.status(400).json({ error: errorMsg });
    }
});

// --- 工具管理接口 ---

// 获取工具列表（支持排序和分页）
app.get('/api/tools', async (req, res) => {
    try {
        const { category, subject_2nd_level, course, research_field, search, sort, page = 1, limit = 12 } = req.query;
        let query = 'SELECT * FROM tools';
        const params = [];
        
        // 构建筛选条件
        const filters = [];
        if (category && category !== '') {
            filters.push('category = ?');
            params.push(category);
        }
        if (subject_2nd_level && subject_2nd_level !== '') {
            filters.push('subject_2nd_level = ?');
            params.push(subject_2nd_level);
        }
        if (course && course !== '') {
            filters.push('course = ?');
            params.push(course);
        }
        if (research_field && research_field !== '') {
            filters.push('research_field = ?');
            params.push(research_field);
        }
        if (search) {
            filters.push('(title LIKE ? OR description LIKE ?)');
            params.push(`%${search}%`, `%${search}%`);
        }
        
        if (filters.length > 0) {
            query += ' WHERE ' + filters.join(' AND');
        }
        
        // 排序选项
        const sortOptions = {
            'downloads': 'downloads DESC',
            'rating': 'rating DESC',
            'newest': 'id DESC',
            'hot': 'hot DESC'
        };
        const orderBy = sortOptions[sort] || sortOptions['newest'];
        query += ` ORDER BY ${orderBy}`;
        
        // 分页
        const offset = (page - 1) * limit;
        query += ' LIMIT ? OFFSET ?';
        params.push(Number(limit), Number(offset));
        
        const tools = await db.all(query, params);
        
        // 获取总数
        const countQuery = query.replace('SELECT *', 'SELECT COUNT(*) as count').replace(` ORDER BY ${orderBy} LIMIT ? OFFSET ?`, '');
        const countParams = params.slice(0, params.length - 2);
        const count = await db.get(countQuery, countParams);
        
        res.json({ tools, total: count.count, page: Number(page), limit: Number(limit) });
    } catch (err) {
        res.status(500).json({ error: '获取工具列表失败：' + err.message });
    }
});

// 获取工具详情
app.get('/api/tools/:id', async (req, res) => {
    try {
        const { id } = req.params;
        const tool = await db.get('SELECT * FROM tools WHERE id = ?', [id]);
        if (!tool) {
            return res.status(404).json({ error: '工具不存在' });
        }
        res.json(tool);
    } catch (err) {
        res.status(500).json({ error: '获取工具详情失败：' + err.message });
    }
});

// 工具评分
app.post('/api/tools/:id/rate', async (req, res) => {
    try {
        const { id } = req.params;
        const { rating } = req.body;
        
        if (!req.session.user) {
            return res.status(403).json({ error: '请先登录后再评分' });
        }
        
        if (!rating || rating < 1 || rating > 5) {
            return res.status(400).json({ error: '评分必须在1-5之间' });
        }
        
        const tool = await db.get('SELECT * FROM tools WHERE id = ?', [id]);
        if (!tool) {
            return res.status(404).json({ error: '工具不存在' });
        }
        
        // 检查是否已评分
        const existingRating = await db.get('SELECT * FROM tool_ratings WHERE tool_id = ? AND user_id = ?', [id, req.session.user.id]);
        
        if (existingRating) {
            // 更新评分
            await db.run('UPDATE tool_ratings SET rating = ? WHERE tool_id = ? AND user_id = ?', [rating, id, req.session.user.id]);
        } else {
            // 插入新评分
            await db.run('INSERT INTO tool_ratings (tool_id, user_id, rating) VALUES (?, ?, ?)', [id, req.session.user.id, rating]);
        }
        
        // 重新计算平均评分
        const ratings = await db.all('SELECT rating FROM tool_ratings WHERE tool_id = ?', [id]);
        const avgRating = ratings.reduce((sum, r) => sum + r.rating, 0) / ratings.length;
        
        // 更新工具评分
        await db.run('UPDATE tools SET rating = ?, rating_count = ? WHERE id = ?', [avgRating, ratings.length, id]);
        
        res.json({ success: true, rating: avgRating, rating_count: ratings.length });
    } catch (err) {
        res.status(500).json({ error: '评分失败：' + err.message });
    }
});

// 记录工具下载
app.post('/api/tools/:id/download', async (req, res) => {
    try {
        const { id } = req.params;
        
        const tool = await db.get('SELECT * FROM tools WHERE id = ?', [id]);
        if (!tool) {
            return res.status(404).json({ error: '工具不存在' });
        }
        
        // 检查用户是否登录
        if (req.session.user) {
            // 检查用户点数是否足够
            const user = await db.get('SELECT points FROM users WHERE id = ?', [req.session.user.id]);
            if (user.points < 1) {
                return res.status(400).json({ error: '使用点数不足，无法使用该工具' });
            }
            
            // 扣除1个使用点数
            await db.run('UPDATE users SET points = points - 1 WHERE id = ?', [req.session.user.id]);
            // 更新session中的点数
            req.session.user.points -= 1;
        }
        
        // 记录下载
        await db.run('INSERT INTO tool_downloads (tool_id, user_id) VALUES (?, ?)', [id, req.session.user?.id || null]);
        
        // 更新下载数
        await db.run('UPDATE tools SET downloads = downloads + 1 WHERE id = ?', [id]);
        
        res.json({ success: true, downloads: tool.downloads + 1, message: req.session.user ? '扣除1个使用点数' : '' });
    } catch (err) {
        res.status(500).json({ error: '记录下载失败：' + err.message });
    }
});

// 删除工具
app.delete('/api/tools/:id', async (req, res) => {
    try {
        const { id } = req.params;
        
        // 权限检查：只有管理员或 zjuncyu 用户可以删除工具
        if (!req.session.user || (req.session.user.username !== 'admin' && req.session.user.username !== 'zjuncyu')) {
            return res.status(403).json({ error: '只有管理员可以删除工具' });
        }
        
        // 获取工具信息，以便删除对应的文件
        const tool = await db.get('SELECT * FROM tools WHERE id = ?', [id]);
        if (!tool) {
            return res.status(404).json({ error: '工具不存在' });
        }
        
        // 提取deployId
        const deployId = tool.url.split('/')[2];
        const deployPath = path.join(DEPLOY_DIR, deployId);
        
        // 删除数据库记录
        await db.run('DELETE FROM tools WHERE id = ?', [id]);
        
        // 删除对应文件
        if (fs.existsSync(deployPath)) {
            fs.rmSync(deployPath, { recursive: true, force: true });
        }
        
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: '删除工具失败：' + err.message });
    }
});

// 修改工具信息（标题和类别）
app.put('/api/tools/:id/edit', async (req, res) => {
    try {
        const { id } = req.params;
        const { title, category } = req.body;
        
        // 检查请求参数
        if (!title || title.trim() === '') {
            return res.status(400).json({ error: '工具名称不能为空' });
        }
        
        if (!category || category.trim() === '') {
            return res.status(400).json({ error: '工具类别不能为空' });
        }
        
        // 权限检查：只有管理员或 zjuncyu 用户可以修改工具信息
        if (!req.session.user || (req.session.user.username !== 'admin' && req.session.user.username !== 'zjuncyu')) {
            return res.status(403).json({ error: '只有管理员可以修改工具信息' });
        }
        
        // 检查工具是否存在
        const tool = await db.get('SELECT * FROM tools WHERE id = ?', [id]);
        if (!tool) {
            return res.status(404).json({ error: '工具不存在' });
        }
        
        // 更新工具信息
        await db.run('UPDATE tools SET title = ?, category = ? WHERE id = ?', [title.trim(), category, id]);
        
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: '修改工具信息失败：' + err.message });
    }
});

// 工具搜索功能
app.get('/api/tools/search', async (req, res) => {
    try {
        const { keyword } = req.query;
        if (!keyword) {
            return res.json([]);
        }
        
        const tools = await db.all('SELECT * FROM tools WHERE title LIKE ? OR category LIKE ?', 
            [`%${keyword}%`, `%${keyword}%`]);
        res.json(tools);
    } catch (err) {
        res.status(500).json({ error: '搜索失败：' + err.message });
    }
});

// --- 知识库接口 --- 

// 创建知识库
app.post('/api/knowledge/create', async (req, res) => {
    try {
        if (!req.session.user) {
            return res.status(403).json({ error: '请先登录' });
        }
        
        const { name, description } = req.body;
        if (!name) {
            return res.status(400).json({ error: '知识库名称不能为空' });
        }
        
        const result = await db.run('INSERT INTO knowledge_bases (name, description, user_id) VALUES (?, ?, ?)', 
            [name, description || '', req.session.user.id]);
        
        res.json({ 
            success: true, 
            kbId: result.lastID 
        });
    } catch (err) {
        res.status(500).json({ error: '创建知识库失败：' + err.message });
    }
});

// 上传知识库文件
app.post('/api/knowledge/upload', kbUpload.single('file'), async (req, res) => {
    try {
        if (!req.session.user) {
            return res.status(403).json({ error: '请先登录' });
        }
        
        const { kbId } = req.body;
        const file = req.file;
        
        if (!file) {
            return res.status(400).json({ error: '请选择要上传的文件' });
        }
        
        // 如果没有指定知识库，创建一个默认知识库
        let knowledgeBaseId = kbId;
        if (!knowledgeBaseId) {
            const result = await db.run('INSERT INTO knowledge_bases (name, description, user_id) VALUES (?, ?, ?)', 
                ['默认知识库', '默认创建的知识库', req.session.user.id]);
            knowledgeBaseId = result.lastID;
        }
        
        // 保存文件信息到数据库
        const insertResult = await db.run('INSERT INTO knowledge_files (kb_id, filename, original_name, file_path, file_size, file_type) VALUES (?, ?, ?, ?, ?, ?)', 
            [knowledgeBaseId, file.filename, file.originalname, file.path, file.size, path.extname(file.originalname).toLowerCase()]);
        
        // 奖励用户5个使用点数
        await db.run('UPDATE users SET points = points + 5 WHERE id = ?', [req.session.user.id]);
        // 更新session中的点数
        req.session.user.points += 5;
        
        res.json({ 
            success: true, 
            message: '文件上传成功，奖励5个使用点数',
            fileId: insertResult.lastID
        });
    } catch (err) {
        res.status(500).json({ error: '上传文件失败：' + err.message });
    }
});

// 获取用户的知识库列表
app.get('/api/knowledge/bases', async (req, res) => {
    try {
        if (!req.session.user) {
            return res.status(403).json({ error: '请先登录' });
        }
        
        const knowledgeBases = await db.all('SELECT * FROM knowledge_bases WHERE user_id = ?', [req.session.user.id]);
        res.json(knowledgeBases);
    } catch (err) {
        res.status(500).json({ error: '获取知识库列表失败：' + err.message });
    }
});

// 获取知识库文件列表
app.get('/api/knowledge/files', async (req, res) => {
    try {
        if (!req.session.user) {
            return res.status(403).json({ error: '请先登录' });
        }
        
        const { kbId } = req.query;
        let query = 'SELECT kf.*, kb.name as kb_name FROM knowledge_files kf JOIN knowledge_bases kb ON kf.kb_id = kb.id WHERE kb.user_id = ?';
        const params = [req.session.user.id];
        
        if (kbId) {
            query += ' AND kf.kb_id = ?';
            params.push(kbId);
        }
        
        const files = await db.all(query, params);
        res.json(files);
    } catch (err) {
        res.status(500).json({ error: '获取文件列表失败：' + err.message });
    }
});

// 提取文本
app.post('/api/knowledge/extract/:fileId', async (req, res) => {
    try {
        if (!req.session.user) {
            return res.status(403).json({ error: '请先登录' });
        }
        
        const { fileId } = req.params;
        
        // 检查文件是否属于当前用户
        const file = await db.get('SELECT kf.*, kb.user_id FROM knowledge_files kf JOIN knowledge_bases kb ON kf.kb_id = kb.id WHERE kf.id = ?', [fileId]);
        if (!file) {
            return res.status(404).json({ error: '文件不存在' });
        }
        
        if (file.user_id !== req.session.user.id) {
            return res.status(403).json({ error: '无权操作该文件' });
        }
        
        let extractedText = '';
        
        // 根据文件类型提取文本
        if (file.file_type === '.txt') {
            // 读取TXT文件
            extractedText = fs.readFileSync(file.file_path, 'utf8');
        } else if (file.file_type === '.pdf') {
            // PDF文件提取
            const dataBuffer = fs.readFileSync(file.file_path);
            const pdfData = await pdfParse(dataBuffer);
            extractedText = pdfData.text;
        } else if (file.file_type === '.doc' || file.file_type === '.docx') {
            // Word文件提取
            const dataBuffer = fs.readFileSync(file.file_path);
            const result = await mammoth.extractRawText({ buffer: dataBuffer });
            extractedText = result.value;
        } else {
            return res.status(400).json({ error: '不支持的文件类型' });
        }
        
        // 更新文件状态
        await db.run('UPDATE knowledge_files SET status = ? WHERE id = ?', ['extracted', fileId]);
        
        // 保存文本片段到数据库
        await db.run('INSERT INTO knowledge_segments (file_id, text, start_pos, end_pos) VALUES (?, ?, ?, ?)', 
            [fileId, extractedText, 0, extractedText.length]);
        
        res.json({ 
            success: true, 
            message: '文本提取成功',
            text: extractedText,
            length: extractedText.length
        });
    } catch (err) {
        res.status(500).json({ error: '文本提取失败：' + err.message });
    }
});

// OCR处理（用于扫描文档或图片）
app.post('/api/knowledge/ocr/:fileId', async (req, res) => {
    try {
        if (!req.session.user) {
            return res.status(403).json({ error: '请先登录' });
        }
        
        const { fileId } = req.params;
        
        // 检查文件是否属于当前用户
        const file = await db.get('SELECT kf.*, kb.user_id FROM knowledge_files kf JOIN knowledge_bases kb ON kf.kb_id = kb.id WHERE kf.id = ?', [fileId]);
        if (!file) {
            return res.status(404).json({ error: '文件不存在' });
        }
        
        if (file.user_id !== req.session.user.id) {
            return res.status(403).json({ error: '无权操作该文件' });
        }
        
        // 只支持图片格式
        const supportedImageTypes = ['.png', '.jpg', '.jpeg', '.gif', '.tiff'];
        if (!supportedImageTypes.includes(file.file_type)) {
            return res.status(400).json({ error: 'OCR仅支持图片格式文件' });
        }
        
        // 创建OCR worker
        const worker = await createWorker();
        
        try {
            // 加载语言模型（中文和英文）
            await worker.loadLanguage('chi_sim+eng');
            await worker.initialize('chi_sim+eng');
            
            // 执行OCR
            const { data: { text } } = await worker.recognize(file.file_path);
            let extractedText = text;
            
            // 更新文件状态
            await db.run('UPDATE knowledge_files SET status = ? WHERE id = ?', ['ocr_processed', fileId]);
            
            // 保存OCR结果到数据库
            await db.run('INSERT INTO knowledge_segments (file_id, text, start_pos, end_pos) VALUES (?, ?, ?, ?)', 
                [fileId, extractedText, 0, extractedText.length]);
            
            res.json({ 
                success: true, 
                message: 'OCR处理成功',
                text: extractedText,
                length: extractedText.length
            });
        } finally {
            // 关闭worker
            await worker.terminate();
        }
    } catch (err) {
        res.status(500).json({ error: 'OCR处理失败：' + err.message });
    }
});

// 向量化处理
app.post('/api/knowledge/vectorize/:fileId', async (req, res) => {
    try {
        if (!req.session.user) {
            return res.status(403).json({ error: '请先登录' });
        }
        
        const { fileId } = req.params;
        
        // 检查文件是否属于当前用户
        const file = await db.get('SELECT kf.*, kb.user_id FROM knowledge_files kf JOIN knowledge_bases kb ON kf.kb_id = kb.id WHERE kf.id = ?', [fileId]);
        if (!file) {
            return res.status(404).json({ error: '文件不存在' });
        }
        
        if (file.user_id !== req.session.user.id) {
            return res.status(403).json({ error: '无权操作该文件' });
        }
        
        // 获取文件的所有文本片段
        const segments = await db.all('SELECT * FROM knowledge_segments WHERE file_id = ?', [fileId]);
        if (segments.length === 0) {
            return res.status(400).json({ error: '该文件还没有提取文本，请先提取文本' });
        }
        
        // 向量化每个文本片段
        for (const segment of segments) {
            // 生成随机向量作为占位符（实际应用中应使用真实的embedding模型）
            // 这里使用384维向量，是常见的embedding维度
            const dimension = 384;
            const embedding = Array.from({ length: dimension }, () => (Math.random() - 0.5) * 2); // 生成-1到1之间的随机数
            
            // 保存向量到数据库
            const result = await db.run('INSERT INTO knowledge_embeddings (segment_id, embedding, dimension) VALUES (?, ?, ?)', 
                [segment.id, JSON.stringify(embedding), dimension]);
            
            // 更新文本片段的embedding_id
            await db.run('UPDATE knowledge_segments SET embedding_id = ? WHERE id = ?', [result.lastID, segment.id]);
        }
        
        // 更新文件状态
        await db.run('UPDATE knowledge_files SET status = ? WHERE id = ?', ['vectorized', fileId]);
        
        res.json({ 
            success: true, 
            message: '向量化处理成功',
            segmentsCount: segments.length,
            dimension: 384
        });
    } catch (err) {
        res.status(500).json({ error: '向量化处理失败：' + err.message });
    }
});

// 向量相似性计算（余弦相似度）
function cosineSimilarity(vec1, vec2) {
    if (vec1.length !== vec2.length) {
        throw new Error('向量维度不匹配');
    }
    
    let dotProduct = 0;
    let norm1 = 0;
    let norm2 = 0;
    
    for (let i = 0; i < vec1.length; i++) {
        dotProduct += vec1[i] * vec2[i];
        norm1 += vec1[i] * vec1[i];
        norm2 += vec2[i] * vec2[i];
    }
    
    norm1 = Math.sqrt(norm1);
    norm2 = Math.sqrt(norm2);
    
    if (norm1 === 0 || norm2 === 0) {
        return 0;
    }
    
    return dotProduct / (norm1 * norm2);
}

// 生成查询向量（占位符）
function generateQueryVector(query, dimension = 384) {
    // 实际应用中应使用真实的embedding模型
    return Array.from({ length: dimension }, () => (Math.random() - 0.5) * 2);
}

// 相似性搜索（基于向量）
app.get('/api/knowledge/search', async (req, res) => {
    try {
        if (!req.session.user) {
            return res.status(403).json({ error: '请先登录' });
        }
        
        const { query, kbId, limit = 10 } = req.query;
        
        if (!query) {
            return res.status(400).json({ error: '搜索关键词不能为空' });
        }
        
        // 生成查询向量
        const queryVector = generateQueryVector(query);
        
        // 获取所有向量化的文本片段
        let vectorQuery = `
            SELECT ks.*, kf.original_name, kf.filename, kb.name as kb_name, ke.embedding 
            FROM knowledge_segments ks 
            JOIN knowledge_files kf ON ks.file_id = kf.id
            JOIN knowledge_bases kb ON kf.kb_id = kb.id
            JOIN knowledge_embeddings ke ON ks.embedding_id = ke.id
            WHERE kb.user_id = ?
        `;
        
        const params = [req.session.user.id];
        
        if (kbId) {
            vectorQuery += ' AND kf.kb_id = ?';
            params.push(kbId);
        }
        
        const segments = await db.all(vectorQuery, params);
        
        // 计算相似度
        const results = segments.map(segment => {
            const embedding = JSON.parse(segment.embedding);
            const similarity = cosineSimilarity(queryVector, embedding);
            return {
                ...segment,
                similarity: similarity
            };
        });
        
        // 按相似度排序并返回
        results.sort((a, b) => b.similarity - a.similarity);
        const topResults = results.slice(0, parseInt(limit));
        
        // 移除embedding字段，避免返回大量数据
        const formattedResults = topResults.map(result => {
            const { embedding, ...rest } = result;
            return rest;
        });
        
        res.json({ 
            success: true, 
            results: formattedResults,
            count: formattedResults.length
        });
    } catch (err) {
        res.status(500).json({ error: '搜索失败：' + err.message });
    }
});

// --- 对话管理API --- 

// 创建对话
app.post('/api/knowledge/conversation', async (req, res) => {
    try {
        if (!req.session.user) {
            return res.status(403).json({ error: '请先登录' });
        }
        
        const { kbId, title } = req.body;
        
        if (!kbId) {
            return res.status(400).json({ error: '知识库ID不能为空' });
        }
        
        const result = await db.run('INSERT INTO knowledge_conversations (user_id, kb_id, title) VALUES (?, ?, ?)', 
            [req.session.user.id, kbId, title || '新对话']);
        
        res.json({ 
            success: true, 
            conversationId: result.lastID,
            title: title || '新对话'
        });
    } catch (err) {
        res.status(500).json({ error: '创建对话失败：' + err.message });
    }
});

// 获取用户对话列表
app.get('/api/knowledge/conversations', async (req, res) => {
    try {
        if (!req.session.user) {
            return res.status(403).json({ error: '请先登录' });
        }
        
        const conversations = await db.all('SELECT * FROM knowledge_conversations WHERE user_id = ? ORDER BY updated_at DESC', 
            [req.session.user.id]);
        
        res.json({ 
            success: true, 
            conversations: conversations
        });
    } catch (err) {
        res.status(500).json({ error: '获取对话列表失败：' + err.message });
    }
});

// 获取对话消息
app.get('/api/knowledge/conversation/:id/messages', async (req, res) => {
    try {
        if (!req.session.user) {
            return res.status(403).json({ error: '请先登录' });
        }
        
        const { id } = req.params;
        
        // 检查对话是否属于当前用户
        const conversation = await db.get('SELECT * FROM knowledge_conversations WHERE id = ? AND user_id = ?', 
            [id, req.session.user.id]);
        
        if (!conversation) {
            return res.status(404).json({ error: '对话不存在' });
        }
        
        const messages = await db.all('SELECT * FROM knowledge_messages WHERE conversation_id = ? ORDER BY created_at ASC', 
            [id]);
        
        res.json({ 
            success: true, 
            messages: messages
        });
    } catch (err) {
        res.status(500).json({ error: '获取对话消息失败：' + err.message });
    }
});

// 发送消息（大模型增强检索）
app.post('/api/knowledge/conversation/:id/message', async (req, res) => {
    try {
        if (!req.session.user) {
            return res.status(403).json({ error: '请先登录' });
        }
        
        const { id } = req.params;
        const { content } = req.body;
        
        if (!content) {
            return res.status(400).json({ error: '消息内容不能为空' });
        }
        
        // 检查对话是否属于当前用户
        const conversation = await db.get('SELECT * FROM knowledge_conversations WHERE id = ? AND user_id = ?', 
            [id, req.session.user.id]);
        
        if (!conversation) {
            return res.status(404).json({ error: '对话不存在' });
        }
        
        // 保存用户消息
        await db.run('INSERT INTO knowledge_messages (conversation_id, role, content) VALUES (?, ?, ?)', 
            [id, 'user', content]);
        
        // 搜索相关知识
        const searchRes = await fetch(`http://localhost:${PORT}/api/knowledge/search?query=${encodeURIComponent(content)}&kbId=${conversation.kb_id}&limit=5`);
        const searchData = await searchRes.json();
        
        // 构建上下文
        const context = searchData.results.map(result => result.text).join('\n');
        
        // 生成回复（占位符，实际应用中应调用大模型）
        const assistantReply = `基于知识库检索结果，为您生成回复：\n\n上下文：\n${context}\n\n回复：\n这是一个基于您的查询和知识库内容生成的回复。在实际应用中，这里会调用大模型生成更智能的回答。\n\n您的问题：${content}`;
        
        // 保存助手回复
        await db.run('INSERT INTO knowledge_messages (conversation_id, role, content) VALUES (?, ?, ?)', 
            [id, 'assistant', assistantReply]);
        
        // 更新对话时间
        await db.run('UPDATE knowledge_conversations SET updated_at = CURRENT_TIMESTAMP WHERE id = ?', [id]);
        
        res.json({ 
            success: true, 
            message: assistantReply
        });
    } catch (err) {
        res.status(500).json({ error: '发送消息失败：' + err.message });
    }
});

// 删除对话
app.delete('/api/knowledge/conversation/:id', async (req, res) => {
    try {
        if (!req.session.user) {
            return res.status(403).json({ error: '请先登录' });
        }
        
        const { id } = req.params;
        
        // 检查对话是否属于当前用户
        const conversation = await db.get('SELECT * FROM knowledge_conversations WHERE id = ? AND user_id = ?', 
            [id, req.session.user.id]);
        
        if (!conversation) {
            return res.status(404).json({ error: '对话不存在' });
        }
        
        // 删除对话消息
        await db.run('DELETE FROM knowledge_messages WHERE conversation_id = ?', [id]);
        
        // 删除对话
        await db.run('DELETE FROM knowledge_conversations WHERE id = ?', [id]);
        
        res.json({ 
            success: true, 
            message: '对话删除成功'
        });
    } catch (err) {
        res.status(500).json({ error: '删除对话失败：' + err.message });
    }
});

// --- 小沪API --- 

// 小沪聊天功能
app.post('/api/xiaohu/chat', async (req, res) => {
    try {
        if (!req.session.user) {
            return res.status(403).json({ error: '请先登录' });
        }
        
        const { message } = req.body;
        
        if (!message) {
            return res.status(400).json({ error: '消息内容不能为空' });
        }
        
        // 检查用户点数是否足够
        const user = await db.get('SELECT points FROM users WHERE id = ?', [req.session.user.id]);
        if (user.points < 5) {
            return res.status(400).json({ error: '使用点数不足，无法使用小沪功能' });
        }
        
        // 扣除5个使用点数
        await db.run('UPDATE users SET points = points - 5 WHERE id = ?', [req.session.user.id]);
        // 更新session中的点数
        req.session.user.points -= 5;
        
        // 模拟小沪回复（实际应用中应调用上海话大模型）
        const responses = [
            '侬好！今朝天气真当好，阿拉一道聊聊上海闲话伐？',
            '上海话老有味道个，侬想学习上海话个啥方面呀？发音、词汇还是语法？',
            '上海闲话个发音特点是平舌音多，翘舌音少，侬要注意区分哦！',
            '“小沪”是上海大学开发个上海话大模型，欢喜侬来使用！',
            '上海话个词汇老丰富个，比如“阿拉”是“我们”，“侬”是“你”，“伊”是“他/她”。',
            '学习上海话个最好办法是多听多说，阿拉一道加油！'
        ];
        
        const randomResponse = responses[Math.floor(Math.random() * responses.length)];
        
        res.json({ 
            success: true, 
            response: randomResponse, 
            message: '扣除5个使用点数' 
        });
    } catch (err) {
        res.status(500).json({ error: '小沪聊天失败：' + err.message });
    }
});

// --- AI中文研究API --- 

// 生成研究内容
app.post('/api/research/generate', async (req, res) => {
    try {
        if (!req.session.user) {
            return res.status(403).json({ error: '请先登录' });
        }
        
        const { modelType, selectedModel, selectedTool, instruction } = req.body;
        
        if (!instruction) {
            return res.status(400).json({ error: '研究指令不能为空' });
        }
        
        // 检查用户点数是否足够
        const user = await db.get('SELECT points FROM users WHERE id = ?', [req.session.user.id]);
        if (user.points < 5) {
            return res.status(400).json({ error: '使用点数不足，无法使用AI中文研究功能' });
        }
        
        // 扣除5个使用点数
        await db.run('UPDATE users SET points = points - 5 WHERE id = ?', [req.session.user.id]);
        // 更新session中的点数
        req.session.user.points -= 5;
        
        // 模拟生成结果（实际应用中应调用大模型）
        const mockResults = {
            "中文处理": `# 中文处理分析结果

## 核心发现
根据您的研究指令，我对中文文本进行了深入分析。结合${selectedTool === 'voyant-tools' ? 'Voyant Tools的文本统计' : '文本特征'}，发现了以下关键信息：

### 主要内容
1. 文本主题聚焦于中文AI研究工具的发展
2. 强调了自然语言处理技术的应用
3. 探讨了跨学科研究的可能性

### 语言特征
- 学术性强，术语使用准确
- 结构清晰，逻辑严谨
- 数据支持充分
`,
            "逻辑推理": `# 逻辑推理分析结果

## 推理过程
1. 首先，我分析了问题的核心逻辑
2. 结合${selectedTool === 'voyant-tools' ? 'Voyant Tools的文本统计数据' : '已知信息'}，进行了深入推理
3. 验证了假设的合理性

## 推理结果
- 结论1：中文AI研究工具具有广阔的发展前景
- 结论2：跨学科合作是未来趋势
- 结论3：需要加强数据资源建设
`,
            "视觉理解": `# 视觉理解分析结果

## 图像分析
通过对图像的深入分析，结合${selectedTool === 'voyant-tools' ? '文本分析结果' : '相关知识'}，发现了以下关键信息：

### 图像内容
1. 展示了AI中文研究平台的界面
2. 包含了工具优选、AI中文研究、知识库三个主要模块
3. 设计风格简洁现代

### 设计特点
- 清晰的视觉层次
- 统一的设计语言
- 良好的用户体验
`
        };
        
        // 1. 调用集成工具（如果选择了Voyant Tools）
        let toolResult = '';
        if (selectedTool === 'voyant-tools') {
            // 模拟调用Voyant Tools API
            toolResult = `## Voyant Tools 分析结果

### 文本统计
- 总词数: 1245
- 独特词数: 456
- 平均词长: 2.8字符
- 关键词: 研究, 中文, AI, 工具

### 高频词汇
1. 研究 (120次)
2. 中文 (95次)
3. AI (88次)
4. 工具 (76次)
5. 分析 (68次)

[查看完整Voyant Tools分析 →](https://voyant-tools.org/?corpus=aHR0cHM6Ly93d3cudm95YW50LXRvb2xzLm9yZy9jb3JwdXMv)
`;
        }
        
        // 2. 生成结果
        const modelResult = mockResults[modelType] || mockResults["中文处理"];
        
        // 3. 结合工具结果和大模型结果
        const finalResult = modelResult + '\n' + (selectedTool === 'voyant-tools' ? toolResult : '');
        
        res.json({ 
            success: true, 
            result: finalResult, 
            message: '扣除5个使用点数' 
        });
    } catch (err) {
        res.status(500).json({ error: '生成研究失败：' + err.message });
    }
});

// --- 生成功能API --- 

// 生成文件摘要
app.post('/api/knowledge/generate/summary/:fileId', async (req, res) => {
    try {
        if (!req.session.user) {
            return res.status(403).json({ error: '请先登录' });
        }
        
        const { fileId } = req.params;
        
        // 检查文件是否属于当前用户
        const file = await db.get('SELECT kf.*, kb.user_id FROM knowledge_files kf JOIN knowledge_bases kb ON kf.kb_id = kb.id WHERE kf.id = ?', [fileId]);
        if (!file) {
            return res.status(404).json({ error: '文件不存在' });
        }
        
        if (file.user_id !== req.session.user.id) {
            return res.status(403).json({ error: '无权操作该文件' });
        }
        
        // 获取文件的所有文本片段
        const segments = await db.all('SELECT * FROM knowledge_segments WHERE file_id = ?', [fileId]);
        if (segments.length === 0) {
            return res.status(400).json({ error: '该文件还没有提取文本，请先提取文本' });
        }
        
        // 拼接所有文本
        const fileContent = segments.map(segment => segment.text).join('\n');
        
        // 生成摘要（占位符，实际应用中应调用大模型）
        const summary = `# ${file.original_name} 摘要\n\n## 核心内容\n这是对文件"${file.original_name}"的自动生成摘要。在实际应用中，这里会调用大模型基于文件内容生成详细的摘要。\n\n## 主要章节\n1. 章节一：介绍\n2. 章节二：核心概念\n3. 章节三：实现方法\n4. 章节四：结论与展望\n\n## 关键要点\n- 要点一：XXXX\n- 要点二：XXXX\n- 要点三：XXXX\n\n## 适用场景\n- 场景一：XXXX\n- 场景二：XXXX\n- 场景三：XXXX\n\n生成时间：${new Date().toLocaleString()}`;
        
        res.json({ 
            success: true, 
            summary: summary
        });
    } catch (err) {
        res.status(500).json({ error: '生成摘要失败：' + err.message });
    }
});

// 生成笔记
app.post('/api/knowledge/generate/notes/:fileId', async (req, res) => {
    try {
        if (!req.session.user) {
            return res.status(403).json({ error: '请先登录' });
        }
        
        const { fileId } = req.params;
        
        // 检查文件是否属于当前用户
        const file = await db.get('SELECT kf.*, kb.user_id FROM knowledge_files kf JOIN knowledge_bases kb ON kf.kb_id = kb.id WHERE kf.id = ?', [fileId]);
        if (!file) {
            return res.status(404).json({ error: '文件不存在' });
        }
        
        if (file.user_id !== req.session.user.id) {
            return res.status(403).json({ error: '无权操作该文件' });
        }
        
        // 获取文件的所有文本片段
        const segments = await db.all('SELECT * FROM knowledge_segments WHERE file_id = ?', [fileId]);
        if (segments.length === 0) {
            return res.status(400).json({ error: '该文件还没有提取文本，请先提取文本' });
        }
        
        // 生成笔记（占位符，实际应用中应调用大模型）
        const notes = `# ${file.original_name} 学习笔记\n\n## 日期：${new Date().toLocaleDateString()}\n## 来源：${file.original_name}\n\n## 笔记内容\n\n### 1. 核心概念\n- **概念一**：\n  定义：XXXX\n  解释：XXXX\n  例子：XXXX\n\n- **概念二**：\n  定义：XXXX\n  解释：XXXX\n  例子：XXXX\n\n### 2. 重点内容\n- 重点一：XXXX\n  - 细节1：XXXX\n  - 细节2：XXXX\n  - 细节3：XXXX\n\n- 重点二：XXXX\n  - 细节1：XXXX\n  - 细节2：XXXX\n\n### 3. 个人思考\n- 思考一：XXXX\n- 思考二：XXXX\n- 思考三：XXXX\n\n### 4. 待解决问题\n- 问题一：XXXX\n- 问题二：XXXX\n\n### 5. 行动建议\n- 建议一：XXXX\n- 建议二：XXXX\n\n生成时间：${new Date().toLocaleString()}`;
        
        res.json({ 
            success: true, 
            notes: notes
        });
    } catch (err) {
        res.status(500).json({ error: '生成笔记失败：' + err.message });
    }
});

// 生成PPT大纲
app.post('/api/knowledge/generate/ppt/:fileId', async (req, res) => {
    try {
        if (!req.session.user) {
            return res.status(403).json({ error: '请先登录' });
        }
        
        const { fileId } = req.params;
        
        // 检查文件是否属于当前用户
        const file = await db.get('SELECT kf.*, kb.user_id FROM knowledge_files kf JOIN knowledge_bases kb ON kf.kb_id = kb.id WHERE kf.id = ?', [fileId]);
        if (!file) {
            return res.status(404).json({ error: '文件不存在' });
        }
        
        if (file.user_id !== req.session.user.id) {
            return res.status(403).json({ error: '无权操作该文件' });
        }
        
        // 获取文件的所有文本片段
        const segments = await db.all('SELECT * FROM knowledge_segments WHERE file_id = ?', [fileId]);
        if (segments.length === 0) {
            return res.status(400).json({ error: '该文件还没有提取文本，请先提取文本' });
        }
        
        // 生成PPT大纲（占位符，实际应用中应调用大模型）
        const pptOutline = `# ${file.original_name} PPT大纲\n\n## 封面\n- 标题：${file.original_name}\n- 副标题：基于AI生成的PPT大纲\n- 演讲者：\n- 日期：${new Date().toLocaleDateString()}\n\n## 目录\n1. 引言\n2. 核心概念\n3. 实现方法\n4. 案例分析\n5. 结果与讨论\n6. 结论与展望\n7. 致谢\n\n## 1. 引言\n- 背景介绍\n- 研究目的\n- 主要内容概览\n\n## 2. 核心概念\n- 概念一\n- 概念二\n- 概念三\n\n## 3. 实现方法\n- 方法概述\n- 技术架构\n- 关键步骤\n\n## 4. 案例分析\n- 案例一\n- 案例二\n- 案例三\n\n## 5. 结果与讨论\n- 实验结果\n- 数据分析\n- 讨论与发现\n\n## 6. 结论与展望\n- 主要结论\n- 创新点\n- 未来工作\n\n## 7. 致谢\n- 感谢名单\n- 参考资料\n\n生成时间：${new Date().toLocaleString()}`;
        
        res.json({ 
            success: true, 
            pptOutline: pptOutline
        });
    } catch (err) {
        res.status(500).json({ error: '生成PPT大纲失败：' + err.message });
    }
});

// 删除知识库文件
app.delete('/api/knowledge/files/:id', async (req, res) => {
    try {
        if (!req.session.user) {
            return res.status(403).json({ error: '请先登录' });
        }
        
        const { id } = req.params;
        
        // 检查文件是否属于当前用户
        const file = await db.get('SELECT kf.*, kb.user_id FROM knowledge_files kf JOIN knowledge_bases kb ON kf.kb_id = kb.id WHERE kf.id = ?', [id]);
        if (!file) {
            return res.status(404).json({ error: '文件不存在' });
        }
        
        if (file.user_id !== req.session.user.id) {
            return res.status(403).json({ error: '无权操作该文件' });
        }
        
        // 删除文件
        if (fs.existsSync(file.file_path)) {
            fs.unlinkSync(file.file_path);
        }
        
        // 删除数据库记录
        await db.run('DELETE FROM knowledge_files WHERE id = ?', [id]);
        
        res.json({ success: true, message: '文件删除成功' });
    } catch (err) {
        res.status(500).json({ error: '删除文件失败：' + err.message });
    }
});

// --- 用户管理接口（仅管理员可用）---

// 获取用户列表
app.get('/api/users', async (req, res) => {
    try {
        // 权限检查：只有管理员或 zjuncyu 可以访问
        if (!req.session.user || (req.session.user.username !== 'admin' && req.session.user.username !== 'zjuncyu')) {
            return res.status(403).json({ error: '只有管理员可以访问用户列表' });
        }
        
        const users = await db.all('SELECT id, username, role FROM users');
        res.json(users);
    } catch (err) {
        res.status(500).json({ error: '获取用户列表失败：' + err.message });
    }
});

// 删除用户
app.delete('/api/users/:id', async (req, res) => {
    try {
        const { id } = req.params;
        
        // 权限检查：只有管理员或 zjuncyu 可以删除用户
        if (!req.session.user || (req.session.user.username !== 'admin' && req.session.user.username !== 'zjuncyu')) {
            return res.status(403).json({ error: '只有管理员可以删除用户' });
        }
        
        await db.run('DELETE FROM users WHERE id = ?', [id]);
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: '删除用户失败：' + err.message });
    }
});

app.listen(PORT, () => console.log(`🚀 服务运行于 http://localhost:${PORT}`));