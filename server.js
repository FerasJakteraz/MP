// server.js - Multiplayer Backend for Państwa Miasta
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');

const app = express();
const server = http.createServer(app);

// Configure CORS for your frontend
const io = new Server(server, {
  cors: {
    origin: process.env.CLIENT_URL || "http://localhost:5173",
    methods: ["GET", "POST"]
  }
});

app.use(cors());
app.use(express.json());

// In-memory storage (use Redis in production)
const rooms = new Map();
const players = new Map();

// Helper to generate room codes
const generateRoomCode = () => {
  return Math.random().toString(36).substring(2, 8).toUpperCase();
};

// Room management
class GameRoom {
  constructor(roomCode, hostId, settings) {
    this.roomCode = roomCode;
    this.hostId = hostId;
    this.players = new Map();
    this.settings = settings;
    this.gameState = 'lobby';
    this.currentRound = 0;
    this.currentLetter = '';
    this.roundAnswers = new Map();
    this.timer = null;
    this.createdAt = Date.now();
  }

  addPlayer(playerId, playerData) {
    this.players.set(playerId, {
      ...playerData,
      score: 0,
      ready: false,
      connected: true
    });
  }

  removePlayer(playerId) {
    this.players.delete(playerId);
  }

  getPlayerCount() {
    return this.players.size;
  }

  getPlayers() {
    return Array.from(this.players.values());
  }

  setPlayerReady(playerId, ready) {
    const player = this.players.get(playerId);
    if (player) {
      player.ready = ready;
    }
  }

  allPlayersReady() {
    return Array.from(this.players.values()).every(p => p.ready);
  }

  startGame() {
    this.gameState = 'game';
    this.currentRound = 1;
    this.selectNewLetter();
  }

  selectNewLetter() {
    const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
    this.currentLetter = letters[Math.floor(Math.random() * letters.length)];
  }

  submitAnswer(playerId, answers) {
    this.roundAnswers.set(playerId, answers);
  }

  calculateScores(validationResults) {
    validationResults.forEach((results, playerId) => {
      const player = this.players.get(playerId);
      if (player) {
        const roundScore = results.reduce((sum, r) => sum + r.points, 0);
        player.score += roundScore;
      }
    });
  }

  nextRound() {
    this.currentRound++;
    this.roundAnswers.clear();
    this.selectNewLetter();
    if (this.currentRound <= this.settings.rounds) {
      this.gameState = 'game';
    } else {
      this.gameState = 'final';
    }
  }

  reset() {
    this.gameState = 'lobby';
    this.currentRound = 0;
    this.roundAnswers.clear();
    this.players.forEach(p => {
      p.score = 0;
      p.ready = false;
    });
  }
}

// Socket.io event handlers
io.on('connection', (socket) => {
  console.log('Player connected:', socket.id);

  // Create a new room
  socket.on('create-room', (data, callback) => {
    const { playerName, avatar, settings } = data;
    const roomCode = generateRoomCode();
    
    const room = new GameRoom(roomCode, socket.id, settings);
    room.addPlayer(socket.id, {
      id: socket.id,
      name: playerName,
      avatar: avatar,
      isHost: true
    });

    rooms.set(roomCode, room);
    players.set(socket.id, { roomCode, isHost: true });
    
    socket.join(roomCode);
    
    callback({ 
      success: true, 
      roomCode,
      players: room.getPlayers()
    });

    console.log(`Room ${roomCode} created by ${playerName}`);
  });

  // Join existing room
  socket.on('join-room', (data, callback) => {
    const { roomCode, playerName, avatar } = data;
    const room = rooms.get(roomCode);

    if (!room) {
      return callback({ success: false, error: 'Room not found' });
    }

    if (room.gameState !== 'lobby') {
      return callback({ success: false, error: 'Game already in progress' });
    }

    room.addPlayer(socket.id, {
      id: socket.id,
      name: playerName,
      avatar: avatar,
      isHost: false
    });

    players.set(socket.id, { roomCode, isHost: false });
    socket.join(roomCode);

    // Notify all players in the room
    io.to(roomCode).emit('player-joined', {
      player: room.players.get(socket.id),
      players: room.getPlayers()
    });

    callback({ 
      success: true, 
      players: room.getPlayers(),
      settings: room.settings,
      hostId: room.hostId
    });

    console.log(`${playerName} joined room ${roomCode}`);
  });

  // Player ready toggle
  socket.on('player-ready', (data) => {
    const playerInfo = players.get(socket.id);
    if (!playerInfo) return;

    const room = rooms.get(playerInfo.roomCode);
    if (!room) return;

    room.setPlayerReady(socket.id, data.ready);
    
    io.to(playerInfo.roomCode).emit('player-status-changed', {
      playerId: socket.id,
      ready: data.ready,
      players: room.getPlayers()
    });
  });

  // Start game (host only)
  socket.on('start-game', () => {
    const playerInfo = players.get(socket.id);
    if (!playerInfo || !playerInfo.isHost) return;

    const room = rooms.get(playerInfo.roomCode);
    if (!room) return;

    room.startGame();

    io.to(playerInfo.roomCode).emit('game-started', {
      currentLetter: room.currentLetter,
      currentRound: room.currentRound,
      totalRounds: room.settings.rounds,
      duration: room.settings.duration
    });

    console.log(`Game started in room ${playerInfo.roomCode}`);
  });

  // Submit answers
  socket.on('submit-answers', (data) => {
    const playerInfo = players.get(socket.id);
    if (!playerInfo) return;

    const room = rooms.get(playerInfo.roomCode);
    if (!room) return;

    room.submitAnswer(socket.id, data.answers);

    // Notify host of submission
    io.to(room.hostId).emit('player-submitted', {
      playerId: socket.id,
      playerName: room.players.get(socket.id).name,
      submitted: true
    });

    console.log(`Player ${socket.id} submitted answers in room ${playerInfo.roomCode}`);
  });

  // Round end (triggered by timer)
  socket.on('round-end', (data) => {
    const playerInfo = players.get(socket.id);
    if (!playerInfo || !playerInfo.isHost) return;

    const room = rooms.get(playerInfo.roomCode);
    if (!room) return;

    // Collect all answers
    const allAnswers = [];
    room.roundAnswers.forEach((answers, playerId) => {
      const player = room.players.get(playerId);
      allAnswers.push({
        playerId,
        playerName: player.name,
        answers
      });
    });

    // Send validation results (you can do server-side validation here)
    room.calculateScores(data.validationResults);

    io.to(playerInfo.roomCode).emit('round-ended', {
      allAnswers,
      players: room.getPlayers(),
      currentRound: room.currentRound
    });
  });

  // Next round
  socket.on('next-round', () => {
    const playerInfo = players.get(socket.id);
    if (!playerInfo || !playerInfo.isHost) return;

    const room = rooms.get(playerInfo.roomCode);
    if (!room) return;

    room.nextRound();

    if (room.gameState === 'game') {
      io.to(playerInfo.roomCode).emit('game-started', {
        currentLetter: room.currentLetter,
        currentRound: room.currentRound,
        totalRounds: room.settings.rounds,
        duration: room.settings.duration
      });
    } else if (room.gameState === 'final') {
      io.to(playerInfo.roomCode).emit('game-finished', {
        players: room.getPlayers()
      });
    }
  });

  // Restart game
  socket.on('restart-game', () => {
    const playerInfo = players.get(socket.id);
    if (!playerInfo || !playerInfo.isHost) return;

    const room = rooms.get(playerInfo.roomCode);
    if (!room) return;

    room.reset();

    io.to(playerInfo.roomCode).emit('game-reset', {
      players: room.getPlayers()
    });
  });

  // Leave room
  socket.on('leave-room', () => {
    handlePlayerDisconnect(socket);
  });

  // Disconnect
  socket.on('disconnect', () => {
    console.log('Player disconnected:', socket.id);
    handlePlayerDisconnect(socket);
  });

  // Helper function to handle disconnections
  function handlePlayerDisconnect(socket) {
    const playerInfo = players.get(socket.id);
    if (!playerInfo) return;

    const room = rooms.get(playerInfo.roomCode);
    if (!room) return;

    room.removePlayer(socket.id);
    players.delete(socket.id);

    // If host left, assign new host
    if (playerInfo.isHost && room.getPlayerCount() > 0) {
      const newHost = room.getPlayers()[0];
      room.hostId = newHost.id;
      newHost.isHost = true;
      
      io.to(playerInfo.roomCode).emit('host-changed', {
        newHostId: newHost.id,
        players: room.getPlayers()
      });
    }

    // Notify remaining players
    io.to(playerInfo.roomCode).emit('player-left', {
      playerId: socket.id,
      players: room.getPlayers()
    });

    // Delete room if empty
    if (room.getPlayerCount() === 0) {
      rooms.delete(playerInfo.roomCode);
      console.log(`Room ${playerInfo.roomCode} deleted`);
    }
  }
});

// Health check endpoint
app.get('/health', (req, res) => {
  res.json({ 
    status: 'ok', 
    rooms: rooms.size,
    players: players.size 
  });
});

// Start server
const PORT = process.env.PORT || 3001;
server.listen(PORT, () => {
  console.log(`🎮 Multiplayer server running on port ${PORT}`);
});

// Cleanup old rooms (every 1 hour)
setInterval(() => {
  const now = Date.now();
  const maxAge = 2 * 60 * 60 * 1000; // 2 hours
  
  rooms.forEach((room, roomCode) => {
    if (now - room.createdAt > maxAge && room.getPlayerCount() === 0) {
      rooms.delete(roomCode);
      console.log(`Cleaned up old room: ${roomCode}`);
    }
  });
}, 60 * 60 * 1000);
