const express = require('express');
const http = require('http');
const fs = require('fs');
const zlib = require('zlib');
const path = require('path');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.get('/', (req, res) => {
  res.sendFile(__dirname + '/index.html');
});

// 55万語の日本語辞書を読み込む
let dictionary = new Set(["憲法", "郵便", "学校", "宇宙", "野球", "音楽", "時間", "世界", "日本"]);
console.log('日本語辞書を読み込み中...');
try {
  const dictDir = path.join(__dirname, 'node_modules', 'kuromoji', 'dict');
  const files = fs.readdirSync(dictDir).filter(f => f.endsWith('.dat.gz'));
  files.forEach(file => {
    const buffer = zlib.gunzipSync(fs.readFileSync(path.join(dictDir, file)));
    const text = buffer.toString('utf8');
    const matches = text.match(/[\u3040-\u309F\u30A0-\u30FF\u4E00-\u9FAF]{2,}/g);
    if (matches) matches.forEach(word => dictionary.add(word));
  });
  console.log(`辞書読み込み完了：${dictionary.size.toLocaleString()} 語`);
} catch (err) {
  console.log('辞書読み込みエラー:', err.message);
}

// 部屋（ルームID）ごとのゲーム状態を保存するオブジェクト
const rooms = {};

function createInitialRoomState() {
  return {
    leftWord: "",
    leftPlayer: "",
    leftSocketId: "",
    rightWord: "",
    rightPlayer: "",
    rightSocketId: "",
    score: 0,
    combo: 0,
    usedWords: [],
    history: [],
    members: {} // socket.id -> プレイヤー名
  };
}

io.on('connection', (socket) => {
  let currentRoom = null;

  // 部屋を作成・入室する
  socket.on('joinRoom', ({ roomId, playerName }) => {
    const cleanRoom = roomId.trim();
    const cleanName = playerName.trim() || '名無し';
    if (!cleanRoom) return;

    // すでに別の部屋にいたら抜ける
    if (currentRoom && rooms[currentRoom]) {
      socket.leave(currentRoom);
      delete rooms[currentRoom].members[socket.id];
      io.to(currentRoom).emit('syncState', rooms[currentRoom]);
    }

    currentRoom = cleanRoom;
    socket.join(currentRoom);

    // 部屋がまだ無ければ新しく作る
    if (!rooms[currentRoom]) {
      rooms[currentRoom] = createInitialRoomState();
    }

    rooms[currentRoom].members[socket.id] = cleanName;
    socket.emit('joinedSuccess', currentRoom);
    io.to(currentRoom).emit('syncState', rooms[currentRoom]);
  });

  // 左または右に言葉が打ち込まれたとき
  socket.on('submitPart', ({ side, text }) => {
    if (!currentRoom || !rooms[currentRoom]) return;
    const state = rooms[currentRoom];
    const cleanText = text.trim();
    const playerName = state.members[socket.id] || '名無し';
    if (!cleanText) return;

    // 1人で左右両方を入れるのを防ぐチェック（部屋に2人以上いる場合）
    const memberCount = Object.keys(state.members).length;
    if (memberCount >= 2) {
      if (side === 'left' && state.rightSocketId === socket.id) {
        socket.emit('judgment', { success: false, message: '右はあなたが打ったので、左は相方に任せよう！' });
        return;
      }
      if (side === 'right' && state.leftSocketId === socket.id) {
        socket.emit('judgment', { success: false, message: '左はあなたが打ったので、右は相方に任せよう！' });
        return;
      }
    }

    if (side === 'left') {
      state.leftWord = cleanText;
      state.leftPlayer = playerName;
      state.leftSocketId = socket.id;
    } else if (side === 'right') {
      state.rightWord = cleanText;
      state.rightPlayer = playerName;
      state.rightSocketId = socket.id;
    }

    // 両方の枠が埋まったら合体判定！
    if (state.leftWord && state.rightWord) {
      const combined = state.leftWord + state.rightWord;

      if (state.usedWords.includes(combined)) {
        io.to(currentRoom).emit('judgment', {
          success: false,
          message: `「${combined}」はさっき作りました！別の言葉にしよう！`
        });
      } else if (dictionary.has(combined)) {
        state.combo += 1;
        const points = combined.length * 100 * state.combo;
        state.score += points;
        state.usedWords.push(combined);

        const record = `【${combined}】完成！（${state.leftPlayer}「${state.leftWord}」＋ ${state.rightPlayer}「${state.rightWord}」） +${points}点`;
        state.history.unshift(record);
        if (state.history.length > 15) state.history.pop();

        io.to(currentRoom).emit('judgment', {
          success: true,
          message: `大成功！！【${combined}】完成！（${state.combo}コンボ！）`,
          record
        });
      } else {
        state.combo = 0;
        io.to(currentRoom).emit('judgment', {
          success: false,
          message: `残念！「${combined}」は辞書にありません…（コンボ途切れ）`
        });
      }

      // 判定後に枠をリセット
      state.leftWord = "";
      state.leftPlayer = "";
      state.leftSocketId = "";
      state.rightWord = "";
      state.rightPlayer = "";
      state.rightSocketId = "";
    }

    io.to(currentRoom).emit('syncState', state);
  });

  // 入力を取り消す
  socket.on('clearSlot', (side) => {
    if (!currentRoom || !rooms[currentRoom]) return;
    const state = rooms[currentRoom];
    if (side === 'left') { state.leftWord = ""; state.leftPlayer = ""; state.leftSocketId = ""; }
    if (side === 'right') { state.rightWord = ""; state.rightPlayer = ""; state.rightSocketId = ""; }
    io.to(currentRoom).emit('syncState', state);
  });

  // 部屋のスコアをリセット
  socket.on('resetGame', () => {
    if (!currentRoom || !rooms[currentRoom]) return;
    const currentMembers = rooms[currentRoom].members;
    rooms[currentRoom] = createInitialRoomState();
    rooms[currentRoom].members = currentMembers;
    io.to(currentRoom).emit('syncState', rooms[currentRoom]);
  });

  // 切断時の処理
  socket.on('disconnect', () => {
    if (currentRoom && rooms[currentRoom]) {
      delete rooms[currentRoom].members[socket.id];
      // 全員退出したら部屋を削除してメモリを節約
      if (Object.keys(rooms[currentRoom].members).length === 0) {
        delete rooms[currentRoom];
      } else {
        io.to(currentRoom).emit('syncState', rooms[currentRoom]);
      }
    }
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`サーバー起動中: ポート ${PORT}`);
});
