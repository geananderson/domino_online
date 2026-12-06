const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static(path.join(__dirname, 'public')));

const rooms = {};

// Assentos na mesa quadrada:
// 0: Sup. Esquerdo | 1: Sup. Direito | 2: Inf. Direito | 3: Inf. Esquerdo
// Sentido anti-horário (para a direita de quem joga): 3 -> 2 -> 1 -> 0 -> 3
// Diagonais opostas: (0 e 2) e (1 e 3)
const OPPOSITE_SEAT = { 0: 2, 1: 3, 2: 0, 3: 1 };

function createDeck() {
  const deck = [];
  for (let i = 0; i <= 6; i++) {
    for (let j = i; j <= 6; j++) {
      deck.push([i, j]);
    }
  }
  return deck;
}

function shuffle(array) {
  for (let i = array.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [array[i], array[j]] = [array[j], array[i]];
  }
  return array;
}

function countPoints(hand) {
  return hand.reduce((sum, tile) => sum + tile[0] + tile[1], 0);
}

function hasValidMove(hand, leftEnd, rightEnd) {
  if (leftEnd === null) return true;
  return hand.some(
    ([a, b]) => a === leftEnd || b === leftEnd || a === rightEnd || b === rightEnd
  );
}

function checkBlockedGame(room) {
  if (room.board.length === 0) return false;
  const canBuy = room.mode === 'classic7' && room.players.length < 4 && room.boneyard.length > 0;
  if (canBuy) return false;

  const activePlayers = room.players.filter((p) => p.hand.length > 0);
  if (activePlayers.length <= 1) return false;

  return activePlayers.every(
    (p) => !hasValidMove(p.hand, room.leftEnd, room.rightEnd)
  );
}

function getTeamLabel(room, teamNumber) {
  if (!teamNumber) return null;
  const members = room.players
    .filter((p) => p.team === teamNumber)
    .map((p) => p.name)
    .sort((a, b) => a.localeCompare(b, 'pt-BR', { sensitivity: 'base' }));

  if (members.length < 2) return null;
  return `Dupla: ${members[0]} e ${members[1]}`;
}

// Ordena os jogadores em SENTIDO ANTI-HORÁRIO ao redor da mesa (3 -> 2 -> 1 -> 0)
function arrangePlayersBySeats(room) {
  const occupiedSeats = new Set(
    room.players.map((p) => p.seat).filter((s) => s !== null && s !== undefined)
  );

  room.players.forEach((p) => {
    if (p.seat === null || p.seat === undefined) {
      for (let s = 0; s < 4; s++) {
        if (!occupiedSeats.has(s)) {
          p.seat = s;
          occupiedSeats.add(s);
          if (p.team) {
            const partner = room.players.find((other) => other.team === p.team && other.id !== p.id);
            const opp = OPPOSITE_SEAT[s];
            if (partner && (partner.seat === null || partner.seat === undefined) && !occupiedSeats.has(opp)) {
              partner.seat = opp;
              occupiedSeats.add(opp);
            }
          }
          break;
        }
      }
    }
  });

  room.players.sort((a, b) => b.seat - a.seat);
}

function getRequiredOpeningTile(room) {
  let highestDouble = -1;
  let ownerIndex = -1;

  room.players.forEach((p, idx) => {
    p.hand.forEach(([a, b]) => {
      if (a === b && a > highestDouble) {
        highestDouble = a;
        ownerIndex = idx;
      }
    });
  });

  if (highestDouble !== -1) {
    return { tile: [highestDouble, highestDouble], ownerIndex, isDouble: true };
  }

  let highestSum = -1;
  let bestTile = null;
  room.players.forEach((p, idx) => {
    p.hand.forEach(([a, b]) => {
      if (a + b > highestSum) {
        highestSum = a + b;
        bestTile = [a, b];
        ownerIndex = idx;
      }
    });
  });

  return { tile: bestTile, ownerIndex, isDouble: false };
}

// Fase 1: Embaralhar e colocar as 28 peças viradas na mesa
function startPickingPhase(room) {
  arrangePlayersBySeats(room);

  const deck = shuffle(createDeck());
  room.board = [];
  room.leftEnd = null;
  room.rightEnd = null;
  room.status = 'picking';
  room.roundSummary = null;
  room.shuffleId = Date.now();
  room.turnIndex = -1;

  room.players.forEach((player) => {
    player.hand = [];
    if (room.mode === 'classic7') player.targetCount = 7;
    else if (room.mode === 'dormes6') player.targetCount = 6;
    else if (room.mode === 'burrinha') player.targetCount = player.burrinhaCount || 3;
  });

  room.pool = deck.map((tile, idx) => ({
    slot: idx,
    tile,
    taken: false,
  }));

  broadcastState(room);
}

// Fase 2: Todos pegaram suas peças -> Configura quem pode abrir a rodada
function beginGameplay(room) {
  room.boneyard = room.pool.filter((item) => !item.taken).map((item) => item.tile);
  room.pool = [];
  room.status = 'playing';

  if (room.mode === 'burrinha' || room.openingRule === 'highest_double') {
    room.turnIndex = -1;
  } else if (room.openingRule === 'winner_team') {
    room.turnIndex = -1;
  } else if (room.openingRule === 'winner_single') {
    const winnerIdx = room.players.findIndex((p) => p.id === room.nextOpenerPlayerId);
    room.turnIndex = winnerIdx !== -1 ? winnerIdx : 0;
  }

  broadcastState(room);
}

function broadcastState(room) {
  const isBoardEmpty = room.status === 'playing' && room.board.length === 0;
  const isHighestDoubleOpen =
    isBoardEmpty && (room.mode === 'burrinha' || room.openingRule === 'highest_double');
  const isTeamChoiceOpen =
    isBoardEmpty && room.mode !== 'burrinha' && room.openingRule === 'winner_team';

  room.players.forEach((player) => {
    const sanitizedPlayers = room.players.map((p, idx) => {
      let canAct = false;
      if (room.status === 'playing') {
        if (isHighestDoubleOpen) {
          canAct = false;
        } else if (isTeamChoiceOpen) {
          canAct = p.team === room.nextOpenerTeam;
        } else {
          canAct = idx === room.turnIndex;
        }
      }

      return {
        id: p.id,
        name: p.name,
        seat: p.seat !== undefined ? p.seat : null,
        team: p.team || null,
        teamLabel: getTeamLabel(room, p.team),
        points: p.points || 0,
        rodadas: p.rodadas || 0,
        cardCount: p.hand.length,
        targetCount: p.targetCount || 0,
        burrinhaCount: p.burrinhaCount,
        isTurn: canAct,
        hand: p.id === player.id ? p.hand : null,
      };
    });

    const sanitizedPool =
      room.status === 'picking'
        ? room.pool.map((item) => ({ slot: item.slot, taken: item.taken }))
        : [];

    io.to(player.id).emit('gameState', {
      roomId: room.id,
      mode: room.mode,
      status: room.status,
      openingRule: room.openingRule,
      isHighestDoubleOpen,
      isTeamChoiceOpen,
      nextOpenerTeamLabel: isTeamChoiceOpen ? getTeamLabel(room, room.nextOpenerTeam) : null,
      tieCarryBonus: room.tieCarryBonus || 0,
      hostId: room.hostId,
      shuffleId: room.shuffleId,
      pool: sanitizedPool,
      board: room.board,
      leftEnd: room.leftEnd,
      rightEnd: room.rightEnd,
      boneyardCount: room.boneyard.length,
      players: sanitizedPlayers,
      roundSummary: room.roundSummary || null,
    });
  });
}

// Pontuação e regra de Volta Completa (6 pontos = 1 rodada)
function finishStandardRound(room, winnerPlayer, winType, detailText) {
  room.status = 'round_over';

  let basePoints = 1;
  let bonusApplied = 0;

  if (winType === 'normal' || winType === 'blocked') {
    bonusApplied = room.tieCarryBonus || 0;
    basePoints = 1 + bonusApplied;
  } else if (winType === 'carroca') {
    basePoints = 2;
  } else if (winType === 'cruzada') {
    basePoints = 3;
  } else if (winType === 'cruzada_carroca') {
    basePoints = 4;
  }

  room.tieCarryBonus = 0;

  const isTeamGame = Boolean(winnerPlayer.team);
  const beneficiaries = isTeamGame
    ? room.players.filter((p) => p.team === winnerPlayer.team)
    : [winnerPlayer];

  beneficiaries.forEach((p) => {
    p.points = (p.points || 0) + basePoints;
  });

  const newPoints = winnerPlayer.points;
  const winnerLabel = isTeamGame ? getTeamLabel(room, winnerPlayer.team) : winnerPlayer.name;
  const bonusNote = bonusApplied > 0 ? ' [inclui +1 pt acumulado do empate]' : '';

  let summary = '';

  if (newPoints >= 6) {
    beneficiaries.forEach((p) => {
      p.rodadas = (p.rodadas || 0) + 1;
    });
    room.players.forEach((p) => {
      p.points = 0;
    });

    room.openingRule = 'highest_double';
    room.nextOpenerTeam = null;
    room.nextOpenerPlayerId = null;

    summary = `🏆 VOLTA COMPLETA! ${winnerLabel} fez ${newPoints} pontos (${detailText}: +${basePoints} pt${bonusNote}), completou 1 RODADA e zerou o placar! Próxima inicia pelo dozão.`;
  } else {
    if (isTeamGame) {
      room.openingRule = 'winner_team';
      room.nextOpenerTeam = winnerPlayer.team;
      room.nextOpenerPlayerId = null;
    } else {
      room.openingRule = 'winner_single';
      room.nextOpenerPlayerId = winnerPlayer.id;
      room.nextOpenerTeam = null;
    }

    summary = `${winnerLabel} venceu (${detailText}) e ganhou +${basePoints} ponto(s)${bonusNote}! Placar: ${newPoints}/6.`;
  }

  room.roundSummary = summary;
  broadcastState(room);
}

// Empate na contagem de pontos em jogo trancado
function finishTieRound(room, tiedScore) {
  room.status = 'round_over';
  room.tieCarryBonus = (room.tieCarryBonus || 0) + 1;
  room.openingRule = 'highest_double';
  room.nextOpenerTeam = null;
  room.nextOpenerPlayerId = null;

  const nextNormalValue = 1 + room.tieCarryBonus;
  room.roundSummary = `⚖️ EMPATE na contagem (${tiedScore} pts)! Ninguém pontuou. A próxima rodada inicia pelo dozão e valerá ${nextNormalValue} ponto(s) na batida normal ou contagem!`;
  broadcastState(room);
}

// Finaliza rodada da Burrinha
function finishBurrinhaRound(room, lastPlacePlayer, penalty, reasonText) {
  room.status = 'round_over';
  lastPlacePlayer.burrinhaCount += penalty;

  let summary = `${lastPlacePlayer.name} ficou por último (${reasonText}) e ganhou +${penalty} peça(s)!`;

  if (lastPlacePlayer.burrinhaCount >= 7) {
    summary = `🫏 ${lastPlacePlayer.name} chegou a ${lastPlacePlayer.burrinhaCount} peças (${reasonText}) e É O BURRINHO! Todos voltam para 3 peças.`;
    room.players.forEach((p) => (p.burrinhaCount = 3));
  } else {
    summary += ` Na próxima rodada puxará ${lastPlacePlayer.burrinhaCount} peças.`;
  }

  room.roundSummary = summary;
  broadcastState(room);
}

function nextTurn(room) {
  if (checkBlockedGame(room)) {
    const activePlayers = room.players.filter((p) => p.hand.length > 0);

    if (room.mode === 'burrinha') {
      activePlayers.sort((a, b) => {
        const ptsDiff = countPoints(b.hand) - countPoints(a.hand);
        if (ptsDiff !== 0) return ptsDiff;
        return b.hand.length - a.hand.length;
      });
      const lastPlace = activePlayers[0];
      finishBurrinhaRound(
        room,
        lastPlace,
        1,
        `jogo trancado com ${countPoints(lastPlace.hand)} pts na mão`
      );
      return;
    } else {
      const scored = activePlayers.map((p) => ({
        player: p,
        pts: countPoints(p.hand),
      }));

      const lowestPoints = Math.min(...scored.map((s) => s.pts));
      const lowestPlayers = scored.filter((s) => s.pts === lowestPoints);

      const hasTeams = room.players.every((p) => Boolean(p.team));
      if (hasTeams) {
        const distinctTeams = new Set(lowestPlayers.map((s) => s.player.team));
        if (distinctTeams.size > 1) {
          finishTieRound(room, lowestPoints);
          return;
        }
      } else {
        if (lowestPlayers.length > 1) {
          finishTieRound(room, lowestPoints);
          return;
        }
      }

      const winner = lowestPlayers[0].player;
      finishStandardRound(
        room,
        winner,
        'blocked',
        `jogo trancado - menor pontuação: ${lowestPoints} pts`
      );
      return;
    }
  }

  for (let i = 1; i <= room.players.length; i++) {
    const candidateIdx = (room.turnIndex + i) % room.players.length;
    if (room.players[candidateIdx].hand.length > 0) {
      room.turnIndex = candidateIdx;
      break;
    }
  }

  broadcastState(room);
}

function resetScoresAndOpening(room) {
  room.openingRule = 'highest_double';
  room.nextOpenerTeam = null;
  room.nextOpenerPlayerId = null;
  room.tieCarryBonus = 0;
  room.players.forEach((p) => {
    p.points = 0;
    p.rodadas = 0;
    p.burrinhaCount = 3;
  });
}

function removePlayerFromRoom(socket) {
  const room = rooms[socket.roomId];
  if (!room) return;

  socket.to(socket.roomId).emit('voice-user-left', socket.id);
  socket.leave(socket.roomId);

  room.players = room.players.filter((p) => p.id !== socket.id);
  socket.roomId = null;

  room.board = [];
  room.pool = [];
  room.boneyard = [];
  room.leftEnd = null;
  room.rightEnd = null;
  room.turnIndex = -1;
  room.roundSummary = null;

  room.players.forEach((p) => {
    p.team = null;
    p.hand = [];
    p.seat = null;
  });
  resetScoresAndOpening(room);

  if (room.players.length === 0) {
    delete rooms[room.id];
  } else {
    if (room.hostId === socket.id) room.hostId = room.players[0].id;
    room.status = 'waiting';
    broadcastState(room);
  }
}

io.on('connection', (socket) => {
  socket.on('joinRoom', ({ roomId, playerName, mode }) => {
    const cleanRoomId = roomId.trim().toUpperCase();
    if (!rooms[cleanRoomId]) {
      rooms[cleanRoomId] = {
        id: cleanRoomId,
        mode: mode || 'classic7',
        hostId: socket.id,
        status: 'waiting',
        openingRule: 'highest_double',
        nextOpenerTeam: null,
        nextOpenerPlayerId: null,
        tieCarryBonus: 0,
        shuffleId: 0,
        players: [],
        pool: [],
        board: [],
        boneyard: [],
        leftEnd: null,
        rightEnd: null,
        turnIndex: -1,
      };
    }

    const room = rooms[cleanRoomId];

    if (mode && room.mode !== mode) {
      const nomesModos = {
        classic7: 'Clássico (7 Peças)',
        dormes6: '6 Peças / Dormes',
        burrinha: 'Burrinha',
      };
      return socket.emit(
        'errorMsg',
        `Esta sala está configurada no modo "${nomesModos[room.mode]}". Selecione o mesmo modo para entrar.`
      );
    }

    if (room.status !== 'waiting') {
      return socket.emit('errorMsg', 'A partida já começou nesta sala.');
    }
    if (room.players.length >= 4) {
      return socket.emit('errorMsg', 'Sala cheia (máximo 4 jogadores).');
    }

    socket.join(cleanRoomId);
    socket.roomId = cleanRoomId;

    room.players.push({
      id: socket.id,
      name: playerName.trim() || `Jogador ${room.players.length + 1}`,
      seat: null,
      team: null,
      points: 0,
      rodadas: 0,
      hand: [],
      targetCount: 7,
      burrinhaCount: 3,
    });

    broadcastState(room);
  });

  socket.on('leaveRoom', () => {
    removePlayerFromRoom(socket);
  });

  // ==========================================
  // ESCOLHA DE LUGARES NA MESA QUADRADA
  // ==========================================
  socket.on('chooseSeat', (seatIndex) => {
    const room = rooms[socket.roomId];
    if (!room || (room.status !== 'waiting' && room.status !== 'round_over')) return;
    if (![0, 1, 2, 3].includes(seatIndex)) return;

    const player = room.players.find((p) => p.id === socket.id);
    if (!player) return;

    const occupant = room.players.find((p) => p.seat === seatIndex && p.id !== player.id);
    if (occupant) {
      return socket.emit('errorMsg', 'Este lugar já está ocupado!');
    }

    if (player.team) {
      const partner = room.players.find((p) => p.team === player.team && p.id !== player.id);
      const oppositeSeat = OPPOSITE_SEAT[seatIndex];
      const oppositeOccupant = room.players.find(
        (p) => p.seat === oppositeSeat && p.id !== player.id && (!partner || p.id !== partner.id)
      );

      if (oppositeOccupant) {
        return socket.emit('errorMsg', 'O lugar oposto para sua dupla já está ocupado!');
      }

      player.seat = seatIndex;
      if (partner) {
        partner.seat = oppositeSeat;
      }
    } else {
      player.seat = seatIndex;
    }

    broadcastState(room);
  });

  // ==========================================
  // SISTEMA DE DUPLAS (APENAS COM 4 JOGADORES)
  // ==========================================
  socket.on('requestTeam', (targetPlayerId) => {
    const room = rooms[socket.roomId];
    if (!room || (room.status !== 'waiting' && room.status !== 'round_over')) return;
    if (room.mode === 'burrinha') return;

    if (room.players.length !== 4) {
      return socket.emit('errorMsg', 'As duplas só podem ser formadas com 4 jogadores na sala.');
    }

    const sender = room.players.find((p) => p.id === socket.id);
    const target = room.players.find((p) => p.id === targetPlayerId);
    if (!sender || !target || sender.id === target.id) return;

    if (sender.team || target.team) {
      return socket.emit('errorMsg', 'Um dos jogadores já está em uma dupla.');
    }

    io.to(target.id).emit('teamInvite', {
      fromId: sender.id,
      fromName: sender.name,
    });
  });

  socket.on('respondTeam', ({ fromId, accepted }) => {
    const room = rooms[socket.roomId];
    if (!room) return;

    const sender = room.players.find((p) => p.id === fromId);
    const receiver = room.players.find((p) => p.id === socket.id);
    if (!sender || !receiver) return;

    if (!accepted) {
      io.to(sender.id).emit('errorMsg', `${receiver.name} recusou o convite de dupla.`);
      return;
    }

    if (room.players.length !== 4) {
      return socket.emit('errorMsg', 'É necessário ter 4 jogadores na sala para formar duplas.');
    }

    if (sender.team || receiver.team) {
      return socket.emit('errorMsg', 'Não foi possível formar a dupla pois alguém já entrou em outra.');
    }

    sender.team = 1;
    receiver.team = 1;

    const otherTwo = room.players.filter((p) => !p.team);
    if (otherTwo.length === 2) {
      otherTwo[0].team = 2;
      otherTwo[1].team = 2;
    }

    room.players.forEach((p) => {
      p.seat = null;
    });
    resetScoresAndOpening(room);

    broadcastState(room);
  });

  socket.on('leaveTeam', () => {
    const room = rooms[socket.roomId];
    if (!room || (room.status !== 'waiting' && room.status !== 'round_over')) return;

    room.players.forEach((p) => {
      p.team = null;
      p.seat = null;
    });
    resetScoresAndOpening(room);

    broadcastState(room);
  });

  socket.on('startGame', () => {
    const room = rooms[socket.roomId];
    if (!room || room.hostId !== socket.id) return;

    if (room.players.length < 2 || room.players.length > 4) {
      return socket.emit('errorMsg', 'É necessário entre 2 e 4 jogadores para iniciar.');
    }

    startPickingPhase(room);
  });

  socket.on('pickPoolTile', (slotIndex) => {
    const room = rooms[socket.roomId];
    if (!room || room.status !== 'picking') return;

    const player = room.players.find((p) => p.id === socket.id);
    if (!player) return;

    if (player.hand.length >= player.targetCount) {
      return socket.emit('errorMsg', 'Você já pegou todas as suas peças!');
    }

    const poolItem = room.pool[slotIndex];
    if (!poolItem || poolItem.taken) return;

    poolItem.taken = true;
    player.hand.push(poolItem.tile);

    const allReady = room.players.every((p) => p.hand.length >= p.targetCount);
    if (allReady) {
      beginGameplay(room);
    } else {
      broadcastState(room);
    }
  });

  socket.on('playTile', ({ tileIndex, side }) => {
    const room = rooms[socket.roomId];
    if (!room || room.status !== 'playing') return;

    const playerIndex = room.players.findIndex((p) => p.id === socket.id);
    if (playerIndex === -1) return;

    const player = room.players[playerIndex];
    const tile = player.hand[tileIndex];
    if (!tile) return;

    const [a, b] = tile;
    const prevLeft = room.leftEnd;
    const prevRight = room.rightEnd;
    const boardWasEmpty = room.board.length === 0;

    if (boardWasEmpty) {
      if (room.mode === 'burrinha' || room.openingRule === 'highest_double') {
        const required = getRequiredOpeningTile(room);
        const isRequiredTile =
          required.tile && a === required.tile[0] && b === required.tile[1];

        if (!isRequiredTile) {
          if (required.ownerIndex === playerIndex) {
            return socket.emit(
              'errorMsg',
              `Você tem a maior carroça [${required.tile[0]}|${required.tile[1]}] e precisa sair com ela!`
            );
          }
          return socket.emit(
            'errorMsg',
            'Você não pode iniciar a rodada! Alguém na mesa possui uma carroça maior.'
          );
        }
      } else if (room.openingRule === 'winner_team') {
        if (player.team !== room.nextOpenerTeam) {
          return socket.emit('errorMsg', 'A dupla vencedora da rodada anterior inicia a partida!');
        }
      } else if (room.openingRule === 'winner_single') {
        if (player.id !== room.nextOpenerPlayerId) {
          return socket.emit('errorMsg', 'O vencedor da rodada anterior inicia a partida!');
        }
      }

      room.turnIndex = playerIndex;
      room.board.push([a, b]);
      room.leftEnd = a;
      room.rightEnd = b;
    } else {
      const currentPlayer = room.players[room.turnIndex];
      if (!currentPlayer || currentPlayer.id !== socket.id) return;

      if (side === 'left') {
        if (b === room.leftEnd) {
          room.board.unshift([a, b]);
          room.leftEnd = a;
        } else if (a === room.leftEnd) {
          room.board.unshift([b, a]);
          room.leftEnd = b;
        } else {
          return socket.emit('errorMsg', 'Jogada inválida na ponta esquerda!');
        }
      } else if (side === 'right') {
        if (a === room.rightEnd) {
          room.board.push([a, b]);
          room.rightEnd = b;
        } else if (b === room.rightEnd) {
          room.board.push([b, a]);
          room.rightEnd = a;
        } else {
          return socket.emit('errorMsg', 'Jogada inválida na ponta direita!');
        }
      }
    }

    player.hand.splice(tileIndex, 1);

    if (player.hand.length === 0) {
      const isCarroca = a === b;
      const isCruzada =
        !boardWasEmpty &&
        prevLeft !== prevRight &&
        ((a === prevLeft && b === prevRight) || (b === prevLeft && a === prevRight));

      if (room.mode === 'burrinha') {
        const remainingPlayers = room.players.filter((p) => p.hand.length > 0);

        if (remainingPlayers.length > 1) {
          nextTurn(room);
          return;
        } else if (remainingPlayers.length === 1) {
          const lastPlace = remainingPlayers[0];
          let penalty = 1;
          let batidaDesc = `batida normal de ${player.name}`;

          if (isCarroca && isCruzada) {
            penalty = 2;
            batidaDesc = `batida cruzada de carroça [${a}|${b}] de ${player.name}`;
          } else if (isCarroca) {
            penalty = 2;
            batidaDesc = `batida de carroça [${a}|${b}] de ${player.name}`;
          } else if (isCruzada) {
            penalty = 2;
            batidaDesc = `batida cruzada [${a}|${b}] de ${player.name}`;
          }

          finishBurrinhaRound(room, lastPlace, penalty, batidaDesc);
          return;
        }
      } else {
        let winType = 'normal';
        let detailText = `batida normal de ${player.name}`;

        if (isCarroca && isCruzada) {
          winType = 'cruzada_carroca';
          detailText = `batida cruzada de carroça [${a}|${b}] de ${player.name}`;
        } else if (isCruzada) {
          winType = 'cruzada';
          detailText = `batida cruzada [${a}|${b}] de ${player.name}`;
        } else if (isCarroca) {
          winType = 'carroca';
          detailText = `batida de carroça [${a}|${b}] de ${player.name}`;
        }

        finishStandardRound(room, player, winType, detailText);
        return;
      }
    }

    nextTurn(room);
  });

  socket.on('drawTile', () => {
    const room = rooms[socket.roomId];
    if (!room || room.status !== 'playing' || room.board.length === 0) return;

    const currentPlayer = room.players[room.turnIndex];
    if (!currentPlayer || currentPlayer.id !== socket.id) return;

    const canBuy = room.mode === 'classic7' && room.players.length < 4;
    if (!canBuy || room.boneyard.length === 0) {
      return socket.emit('errorMsg', 'Não é possível comprar peças neste modo ou monte vazio.');
    }

    const drawn = room.boneyard.pop();
    currentPlayer.hand.push(drawn);
    broadcastState(room);
  });

  socket.on('passTurn', () => {
    const room = rooms[socket.roomId];
    if (!room || room.status !== 'playing' || room.board.length === 0) return;

    const currentPlayer = room.players[room.turnIndex];
    if (!currentPlayer || currentPlayer.id !== socket.id) return;

    if (hasValidMove(currentPlayer.hand, room.leftEnd, room.rightEnd)) {
      return socket.emit('errorMsg', 'Você tem peça para jogar! Não pode passar.');
    }

    const canBuy = room.mode === 'classic7' && room.players.length < 4 && room.boneyard.length > 0;
    if (canBuy) {
      return socket.emit('errorMsg', 'Compre do monte antes de passar!');
    }

    nextTurn(room);
  });

  // ==========================================
  // SINALIZAÇÃO DE VOZ (CALL ESTILO DISCORD)
  // ==========================================
  socket.on('voice-join', () => {
    if (!socket.roomId) return;
    socket.to(socket.roomId).emit('voice-user-joined', socket.id);
  });

  socket.on('voice-leave', () => {
    if (!socket.roomId) return;
    socket.to(socket.roomId).emit('voice-user-left', socket.id);
  });

  socket.on('voice-offer', ({ to, offer }) => {
    io.to(to).emit('voice-offer', { from: socket.id, offer });
  });

  socket.on('voice-answer', ({ to, answer }) => {
    io.to(to).emit('voice-answer', { from: socket.id, answer });
  });

  socket.on('voice-ice', ({ to, candidate }) => {
    io.to(to).emit('voice-ice', { from: socket.id, candidate });
  });

  socket.on('voice-speaking', (isSpeaking) => {
    if (!socket.roomId) return;
    socket.to(socket.roomId).emit('voice-speaking', { id: socket.id, isSpeaking });
  });

  socket.on('disconnect', () => {
    removePlayerFromRoom(socket);
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`Servidor de Dominó rodando em http://localhost:${PORT}`);
});