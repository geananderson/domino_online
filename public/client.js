const socket = io();

// Elementos DOM
const lobbyScreen = document.getElementById('lobby-screen');
const gameScreen = document.getElementById('game-screen');
const errorBox = document.getElementById('error-box');
const toastAlert = document.getElementById('toast-alert');
const boardEl = document.getElementById('board');
const myHandEl = document.getElementById('my-hand');
const playersBarEl = document.getElementById('players-bar');
const statusBanner = document.getElementById('status-banner');
const bannerText = document.getElementById('banner-text');
const seatingContainer = document.getElementById('seating-container');
const btnStart = document.getElementById('btn-start');
const btnDraw = document.getElementById('btn-draw');
const btnPass = document.getElementById('btn-pass');
const sidePicker = document.getElementById('side-picker');

const pickingArea = document.getElementById('picking-area');
const pickingInstruction = document.getElementById('picking-instruction');
const poolGrid = document.getElementById('pool-grid');
const gameplayArea = document.getElementById('gameplay-area');

const teamInviteBanner = document.getElementById('team-invite-banner');
const teamInviteText = document.getElementById('team-invite-text');

let currentState = null;
let selectedTileIndex = null;
let soundEnabled = true;
let lastBoardLength = 0;
let lastShuffleId = 0;
let isShufflingAnim = false;
let pendingInviteFromId = null;
let toastTimer = null;

function showToast(msg) {
  toastAlert.textContent = msg;
  toastAlert.classList.remove('hidden');
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastAlert.classList.add('hidden');
  }, 3500);
}

// ==========================================
// SINTETIZADOR DE SOM DAS PEÇAS
// ==========================================
const audioCtx = new (window.AudioContext || window.webkitAudioContext)();

function playTileClack(pitch = 480) {
  if (!soundEnabled) return;
  if (audioCtx.state === 'suspended') audioCtx.resume();

  const osc = audioCtx.createOscillator();
  const gain = audioCtx.createGain();
  osc.connect(gain);
  gain.connect(audioCtx.destination);

  const now = audioCtx.currentTime;
  osc.type = 'triangle';
  osc.frequency.setValueAtTime(pitch, now);
  osc.frequency.exponentialRampToValueAtTime(95, now + 0.065);

  gain.gain.setValueAtTime(0.5, now);
  gain.gain.exponentialRampToValueAtTime(0.01, now + 0.075);

  osc.start(now);
  osc.stop(now + 0.075);
}

function playShuffleSound() {
  if (!soundEnabled) return;
  [0, 120, 240, 380, 520, 680, 850].forEach((delay) => {
    setTimeout(() => playTileClack(380 + Math.random() * 220), delay);
  });
}

document.getElementById('btn-sound').addEventListener('click', (e) => {
  soundEnabled = !soundEnabled;
  e.target.textContent = soundEnabled ? '🔊' : '🔇';
});

// ==========================================
// CALL DE VOZ ESTILO DISCORD (WEBRTC + STUN/TURN)
// ==========================================
let localStream = null;
let isMuted = false;
let inVoiceCall = false;
const peerConnections = {};
const speakingPeers = {};
const rtcConfig = {
  iceServers: [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    {
      urls: 'turn:openrelay.metered.ca:80',
      username: 'openrelayproject',
      credential: 'openrelayproject',
    },
    {
      urls: 'turn:openrelay.metered.ca:443',
      username: 'openrelayproject',
      credential: 'openrelayproject',
    },
    {
      urls: 'turn:openrelay.metered.ca:443?transport=tcp',
      username: 'openrelayproject',
      credential: 'openrelayproject',
    },
  ],
};

const btnVoiceJoin = document.getElementById('btn-voice-join');
const btnVoiceMute = document.getElementById('btn-voice-mute');
const btnVoiceLeave = document.getElementById('btn-voice-leave');

btnVoiceJoin.addEventListener('click', async () => {
  try {
    localStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
    inVoiceCall = true;
    isMuted = false;

    btnVoiceJoin.classList.add('hidden');
    btnVoiceMute.classList.remove('hidden');
    btnVoiceLeave.classList.remove('hidden');
    btnVoiceMute.textContent = '🎙️ Mutar';
    btnVoiceMute.classList.remove('muted');

    setupVoiceActivityDetector(localStream);
    socket.emit('voice-join');
  } catch (err) {
    showToast('Não foi possível acessar o microfone. Verifique as permissões do navegador.');
  }
});

btnVoiceMute.addEventListener('click', () => {
  if (!localStream) return;
  isMuted = !isMuted;
  localStream.getAudioTracks().forEach((track) => (track.enabled = !isMuted));

  btnVoiceMute.textContent = isMuted ? '🔇 Mutado' : '🎙️ Mutar';
  btnVoiceMute.classList.toggle('muted', isMuted);
  if (isMuted) {
    speakingPeers[socket.id] = false;
    socket.emit('voice-speaking', false);
    updateSpeakingUI();
  }
});

btnVoiceLeave.addEventListener('click', leaveVoiceCall);

function leaveVoiceCall() {
  if (!inVoiceCall) return;
  inVoiceCall = false;

  if (localStream) {
    localStream.getTracks().forEach((t) => t.stop());
    localStream = null;
  }

  Object.keys(peerConnections).forEach((id) => {
    peerConnections[id].close();
    delete peerConnections[id];
    const audioEl = document.getElementById(`audio-${id}`);
    if (audioEl) audioEl.remove();
  });

  speakingPeers[socket.id] = false;
  socket.emit('voice-speaking', false);
  socket.emit('voice-leave');
  updateSpeakingUI();

  btnVoiceJoin.classList.remove('hidden');
  btnVoiceMute.classList.add('hidden');
  btnVoiceLeave.classList.add('hidden');
}

function createPeerConnection(peerId) {
  const pc = new RTCPeerConnection(rtcConfig);
  peerConnections[peerId] = pc;

  if (localStream) {
    localStream.getTracks().forEach((track) => pc.addTrack(track, localStream));
  }

  pc.onicecandidate = (event) => {
    if (event.candidate) {
      socket.emit('voice-ice', { to: peerId, candidate: event.candidate });
    }
  };

  pc.ontrack = (event) => {
    let audioEl = document.getElementById(`audio-${peerId}`);
    if (!audioEl) {
      audioEl = document.createElement('audio');
      audioEl.id = `audio-${peerId}`;
      audioEl.autoplay = true;
      document.getElementById('remote-audios').appendChild(audioEl);
    }
    audioEl.srcObject = event.streams[0];
  };

  return pc;
}

socket.on('voice-user-joined', async (peerId) => {
  if (!inVoiceCall) return;
  const pc = createPeerConnection(peerId);
  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  socket.emit('voice-offer', { to: peerId, offer });
});

socket.on('voice-offer', async ({ from, offer }) => {
  if (!inVoiceCall) return;
  const pc = createPeerConnection(from);
  await pc.setRemoteDescription(new RTCSessionDescription(offer));
  const answer = await pc.createAnswer();
  await pc.setLocalDescription(answer);
  socket.emit('voice-answer', { to: from, answer });
});

socket.on('voice-answer', async ({ from, answer }) => {
  const pc = peerConnections[from];
  if (pc) {
    await pc.setRemoteDescription(new RTCSessionDescription(answer));
  }
});

socket.on('voice-ice', async ({ from, candidate }) => {
  const pc = peerConnections[from];
  if (pc && candidate) {
    await pc.addIceCandidate(new RTCIceCandidate(candidate));
  }
});

socket.on('voice-user-left', (peerId) => {
  if (peerConnections[peerId]) {
    peerConnections[peerId].close();
    delete peerConnections[peerId];
  }
  const audioEl = document.getElementById(`audio-${peerId}`);
  if (audioEl) audioEl.remove();
  delete speakingPeers[peerId];
  updateSpeakingUI();
});

socket.on('voice-speaking', ({ id, isSpeaking }) => {
  speakingPeers[id] = isSpeaking;
  updateSpeakingUI();
});

function setupVoiceActivityDetector(stream) {
  const ctx = new (window.AudioContext || window.webkitAudioContext)();
  const source = ctx.createMediaStreamSource(stream);
  const analyser = ctx.createAnalyser();
  analyser.fftSize = 256;
  source.connect(analyser);

  const data = new Uint8Array(analyser.frequencyBinCount);
  let lastSpeaking = false;

  const checkVolume = () => {
    if (!inVoiceCall) {
      ctx.close();
      return;
    }
    if (!isMuted) {
      analyser.getByteFrequencyData(data);
      const avg = data.reduce((a, b) => a + b, 0) / data.length;
      const nowSpeaking = avg > 18;
      if (nowSpeaking !== lastSpeaking) {
        lastSpeaking = nowSpeaking;
        speakingPeers[socket.id] = nowSpeaking;
        socket.emit('voice-speaking', nowSpeaking);
        updateSpeakingUI();
      }
    }
    requestAnimationFrame(checkVolume);
  };
  checkVolume();
}

function updateSpeakingUI() {
  document.querySelectorAll('.player-badge').forEach((badge) => {
    const pid = badge.dataset.playerId;
    badge.classList.toggle('speaking', Boolean(speakingPeers[pid]));
  });
}

// ==========================================
// BOLINHAS BRANCAS (PIPS)
// ==========================================
const pipPatterns = {
  0: [],
  1: [4],
  2: [2, 6],
  3: [2, 4, 6],
  4: [0, 2, 6, 8],
  5: [0, 2, 4, 6, 8],
  6: [0, 2, 3, 5, 6, 8],
};

function createHalfHTML(value, isHorizontal = false) {
  let pattern = pipPatterns[value] || [];
  if (isHorizontal) {
    if (value === 2) pattern = [0, 8];
    if (value === 3) pattern = [0, 4, 8];
    if (value === 6) pattern = [0, 1, 2, 6, 7, 8];
  }

  let cells = '';
  for (let i = 0; i < 9; i++) {
    cells += pattern.includes(i) ? '<span class="pip"></span>' : '<span></span>';
  }
  return `<div class="tile-half">${cells}</div>`;
}

// ==========================================
// EVENTOS DE SALA, ASSENTOS, DUPLAS E JOGO
// ==========================================
const modeNames = {
  classic7: 'Clássico (7 Peças)',
  dormes6: '6 Peças (Dormes)',
  burrinha: 'Burrinha (3 a 7 Peças)',
};

const seatNames = {
  0: 'Sup. Esquerdo',
  1: 'Sup. Direito',
  2: 'Inf. Direito',
  3: 'Inf. Esquerdo',
};

const OPPOSITE_SEAT = { 0: 2, 1: 3, 2: 0, 3: 1 };

document.querySelectorAll('.seat-slot').forEach((btn) => {
  btn.addEventListener('click', () => {
    const seatIdx = Number(btn.dataset.seat);
    socket.emit('chooseSeat', seatIdx);
  });
});

document.getElementById('btn-join').addEventListener('click', () => {
  const playerName = document.getElementById('player-name').value;
  const roomId = document.getElementById('room-code').value;
  const mode = document.getElementById('game-mode').value;

  if (!playerName || !roomId) {
    errorBox.textContent = 'Preencha seu apelido e o código da sala!';
    return;
  }

  errorBox.textContent = '';
  socket.emit('joinRoom', { roomId, playerName, mode });
});

document.getElementById('btn-leave-room').addEventListener('click', () => {
  leaveVoiceCall();
  socket.emit('leaveRoom');
  currentState = null;
  pendingInviteFromId = null;
  teamInviteBanner.classList.add('hidden');
  toastAlert.classList.add('hidden');
  gameScreen.classList.add('hidden');
  lobbyScreen.classList.remove('hidden');
});

socket.on('teamInvite', ({ fromId, fromName }) => {
  pendingInviteFromId = fromId;
  teamInviteText.textContent = `🤝 ${fromName} quer formar dupla com você!`;
  teamInviteBanner.classList.remove('hidden');
});

document.getElementById('btn-accept-team').addEventListener('click', () => {
  if (pendingInviteFromId) {
    socket.emit('respondTeam', { fromId: pendingInviteFromId, accepted: true });
    pendingInviteFromId = null;
    teamInviteBanner.classList.add('hidden');
  }
});

document.getElementById('btn-decline-team').addEventListener('click', () => {
  if (pendingInviteFromId) {
    socket.emit('respondTeam', { fromId: pendingInviteFromId, accepted: false });
    pendingInviteFromId = null;
    teamInviteBanner.classList.add('hidden');
  }
});

btnStart.addEventListener('click', () => socket.emit('startGame'));
btnDraw.addEventListener('click', () => socket.emit('drawTile'));
btnPass.addEventListener('click', () => socket.emit('passTurn'));

document.getElementById('pick-left').addEventListener('click', () => {
  if (selectedTileIndex !== null) {
    socket.emit('playTile', { tileIndex: selectedTileIndex, side: 'left' });
    hideSidePicker();
  }
});

document.getElementById('pick-right').addEventListener('click', () => {
  if (selectedTileIndex !== null) {
    socket.emit('playTile', { tileIndex: selectedTileIndex, side: 'right' });
    hideSidePicker();
  }
});

document.getElementById('pick-cancel').addEventListener('click', hideSidePicker);

function hideSidePicker() {
  selectedTileIndex = null;
  sidePicker.classList.add('hidden');
}

socket.on('errorMsg', (msg) => {
  if (!lobbyScreen.classList.contains('hidden')) {
    errorBox.textContent = msg;
  } else {
    showToast(msg);
  }
});

socket.on('gameState', (state) => {
  if (state.status === 'playing' && state.board.length > lastBoardLength) {
    playTileClack(500);
  }
  lastBoardLength = state.board.length;

  currentState = state;
  lobbyScreen.classList.add('hidden');
  gameScreen.classList.remove('hidden');

  document.getElementById('display-room').textContent = state.roomId;
  document.getElementById('display-mode').textContent = modeNames[state.mode];
  document.getElementById('boneyard-count').textContent = state.boneyardCount;
  document.getElementById('left-end').textContent = state.leftEnd ?? '-';
  document.getElementById('right-end').textContent = state.rightEnd ?? '-';

  renderPlayers(state);
  renderBanner(state);
  renderTable(state);
  renderMyHand(state);
});

function renderPlayers(state) {
  playersBarEl.innerHTML = '';
  const me = state.players.find((p) => p.id === socket.id);

  const canEditTeams =
    (state.status === 'waiting' || state.status === 'round_over') &&
    state.mode !== 'burrinha' &&
    state.players.length === 4;

  state.players.forEach((p) => {
    const div = document.createElement('div');
    div.dataset.playerId = p.id;
    div.className = `player-badge ${p.isTurn ? 'active-turn' : ''} ${
      speakingPeers[p.id] ? 'speaking' : ''
    }`;

    const countLabel =
      state.status === 'picking'
        ? `Pegou: ${p.cardCount}/${p.targetCount}`
        : `Peças: ${p.cardCount}`;

    const scoreLine =
      state.mode === 'burrinha'
        ? ` | Meta: ${p.burrinhaCount}/7`
        : `<br/><span class="score-pill">Pontos: ${p.points}/6 | Rodadas: ${p.rodadas}</span>`;

    const teamBadge = p.teamLabel
      ? `<span class="team-tag team-${p.team}">${p.teamLabel}</span>`
      : '';

    const infoDiv = document.createElement('div');
    infoDiv.innerHTML = `
      <strong>${p.name} ${p.id === socket.id ? '(Você)' : ''}</strong>${teamBadge}<br/>
      ${countLabel}${scoreLine}
    `;
    div.appendChild(infoDiv);

    if (canEditTeams) {
      if (p.id !== socket.id && !p.team && me && !me.team) {
        const btnTeam = document.createElement('button');
        btnTeam.className = 'btn-team';
        btnTeam.textContent = '🤝 Formar dupla';
        btnTeam.addEventListener('click', () => {
          socket.emit('requestTeam', p.id);
          btnTeam.textContent = 'Convite enviado...';
          btnTeam.disabled = true;
        });
        div.appendChild(btnTeam);
      } else if (p.id === socket.id && p.team) {
        const btnLeaveTeam = document.createElement('button');
        btnLeaveTeam.className = 'btn-team leave-team';
        btnLeaveTeam.textContent = 'Desfazer duplas';
        btnLeaveTeam.addEventListener('click', () => socket.emit('leaveTeam'));
        div.appendChild(btnLeaveTeam);
      }
    }

    playersBarEl.appendChild(div);
  });
}

function renderBanner(state) {
  const isHost = state.hostId === socket.id;

  if (state.status === 'waiting') {
    statusBanner.classList.remove('hidden');
    bannerText.textContent = `Aguardando jogadores (${state.players.length} na sala)...`;
    seatingContainer.classList.remove('hidden');
    renderSeats(state);
    btnStart.classList.toggle('hidden', !isHost);
  } else if (state.status === 'round_over') {
    statusBanner.classList.remove('hidden');
    bannerText.textContent = state.roundSummary;
    seatingContainer.classList.remove('hidden');
    renderSeats(state);
    btnStart.classList.toggle('hidden', !isHost);
  } else {
    statusBanner.classList.add('hidden');
    seatingContainer.classList.add('hidden');
    btnStart.classList.add('hidden');
  }
}

function renderSeats(state) {
  const me = state.players.find((p) => p.id === socket.id);

  [0, 1, 2, 3].forEach((seatIdx) => {
    const btn = document.getElementById(`seat-${seatIdx}`);
    const occupant = state.players.find((p) => p.seat === seatIdx);

    btn.className = 'seat-slot';
    btn.disabled = false;

    if (occupant) {
      btn.classList.add('occupied');
      if (occupant.id === socket.id) btn.classList.add('mine');
      if (occupant.team) btn.classList.add(`team-${occupant.team}-seat`);

      btn.innerHTML = `
        <span class="seat-pos-label">${seatNames[seatIdx]}</span>
        <strong>${occupant.name}${occupant.id === socket.id ? ' (Você)' : ''}</strong>
      `;
      btn.disabled = true;
    } else {
      let blockedForMyTeam = false;
      if (me && me.team) {
        const opp = OPPOSITE_SEAT[seatIdx];
        const oppOccupant = state.players.find(
          (p) => p.seat === opp && p.team !== me.team
        );
        if (oppOccupant) blockedForMyTeam = true;
      }

      btn.innerHTML = `
        <span class="seat-pos-label">${seatNames[seatIdx]}</span>
        <span>${blockedForMyTeam ? 'Reservado' : 'Sentar aqui'}</span>
      `;
      btn.disabled = blockedForMyTeam;
    }
  });
}

function renderTable(state) {
  if (state.status === 'picking') {
    gameplayArea.classList.add('hidden');
    pickingArea.classList.remove('hidden');
    renderPool(state);
  } else {
    pickingArea.classList.add('hidden');
    gameplayArea.classList.remove('hidden');
    renderBoard(state);
  }
}

function renderPool(state) {
  const me = state.players.find((p) => p.id === socket.id);
  const remaining = me ? Math.max(0, me.targetCount - me.cardCount) : 0;

  if (state.shuffleId !== lastShuffleId) {
    lastShuffleId = state.shuffleId;
    isShufflingAnim = true;
    playShuffleSound();
    pickingInstruction.textContent = '🔄 Embaralhando as peças na mesa...';

    setTimeout(() => {
      isShufflingAnim = false;
      poolGrid.classList.remove('shuffling');
      if (currentState && currentState.status === 'picking') {
        renderPool(currentState);
      }
    }, 1350);
  }

  if (!isShufflingAnim) {
    pickingInstruction.textContent =
      remaining > 0
        ? `Clique nas peças viradas para puxar! Faltam ${remaining} peça(s).`
        : '✅ Você já pegou suas peças! Aguardando os amigos...';
  }

  poolGrid.innerHTML = '';
  if (isShufflingAnim) poolGrid.classList.add('shuffling');

  state.pool.forEach((item) => {
    const tileBtn = document.createElement('div');
    tileBtn.className = `facedown-tile ${item.taken ? 'taken' : ''}`;
    tileBtn.addEventListener('click', () => {
      if (isShufflingAnim || item.taken || remaining <= 0) return;
      playTileClack(620);
      socket.emit('pickPoolTile', item.slot);
    });
    poolGrid.appendChild(tileBtn);
  });
}

function renderBoard(state) {
  boardEl.innerHTML = '';
  state.board.forEach(([a, b]) => {
    const isDouble = a === b;
    const isHorizontal = !isDouble;
    const tileDiv = document.createElement('div');
    tileDiv.className = `tile ${isDouble ? 'vertical' : 'horizontal'}`;
    tileDiv.innerHTML = createHalfHTML(a, isHorizontal) + createHalfHTML(b, isHorizontal);
    boardEl.appendChild(tileDiv);
  });

  boardEl.scrollLeft = boardEl.scrollWidth;
}

function renderMyHand(state) {
  myHandEl.innerHTML = '';
  hideSidePicker();

  const me = state.players.find((p) => p.id === socket.id);
  if (!me || !me.hand) return;

  const isBoardEmpty = state.status === 'playing' && state.board.length === 0;

  if (state.status === 'waiting' || state.status === 'round_over') {
    document.getElementById('turn-indicator').textContent = '🪑 Escolha seu lugar e aguarde iniciar...';
    btnDraw.classList.add('hidden');
    btnPass.classList.add('hidden');
  } else if (state.status === 'picking') {
    document.getElementById('turn-indicator').textContent = '🖐️ Puxe suas peças da mesa';
    btnDraw.classList.add('hidden');
    btnPass.classList.add('hidden');
  } else if (state.isHighestDoubleOpen) {
    document.getElementById('turn-indicator').textContent = '🎲 Quem tirou a maior carroça inicia!';
    btnDraw.classList.add('hidden');
    btnPass.classList.add('hidden');
  } else if (state.isTeamChoiceOpen) {
    document.getElementById('turn-indicator').textContent = me.isTurn
      ? '🟢 SUA DUPLA VENCEU! Escolha qualquer peça para abrir a parada!'
      : `⏳ Aguardando ${state.nextOpenerTeamLabel} iniciar...`;
    btnDraw.classList.add('hidden');
    btnPass.classList.add('hidden');
  } else {
    const isMyTurn = me.isTurn;
    if (isBoardEmpty && isMyTurn) {
      document.getElementById('turn-indicator').textContent =
        '🟢 VOCÊ VENCEU A ANTERIOR! Escolha qualquer peça para iniciar!';
    } else {
      document.getElementById('turn-indicator').textContent = isMyTurn
        ? '🟢 SUA VEZ DE JOGAR!'
        : '⏳ Aguardando oponente...';
    }

    const canBuy =
      !isBoardEmpty &&
      state.mode === 'classic7' &&
      state.players.length < 4 &&
      state.boneyardCount > 0;
    btnDraw.classList.toggle('hidden', !(isMyTurn && canBuy));
    btnPass.classList.toggle('hidden', !(isMyTurn && !isBoardEmpty));
  }

  me.hand.forEach(([a, b], index) => {
    const tileDiv = document.createElement('div');
    tileDiv.className = 'tile';
    tileDiv.innerHTML = createHalfHTML(a, false) + createHalfHTML(b, false);

    tileDiv.addEventListener('click', () => handleTileClick(index, a, b));
    myHandEl.appendChild(tileDiv);
  });
}

function handleTileClick(index, a, b) {
  if (!currentState || currentState.status !== 'playing') return;
  const me = currentState.players.find((p) => p.id === socket.id);
  if (!me) return;

  if (currentState.board.length === 0 || currentState.leftEnd === null) {
    if (currentState.isHighestDoubleOpen || me.isTurn) {
      socket.emit('playTile', { tileIndex: index, side: 'right' });
    }
    return;
  }

  if (!me.isTurn) return;

  const { leftEnd, rightEnd } = currentState;
  const fitsLeft = a === leftEnd || b === leftEnd;
  const fitsRight = a === rightEnd || b === rightEnd;

  if (!fitsLeft && !fitsRight) return;

  if (fitsLeft && fitsRight) {
    selectedTileIndex = index;
    sidePicker.classList.remove('hidden');
  } else if (fitsLeft) {
    socket.emit('playTile', { tileIndex: index, side: 'left' });
  } else {
    socket.emit('playTile', { tileIndex: index, side: 'right' });
  }
}