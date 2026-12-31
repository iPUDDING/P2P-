// Palabras para los códigos de sala: cortas, sin tildes ni eñes, fáciles de dictar.
import { randomInt } from './util.js';

export const WORDS = `
abeja abrigo aceite agua aguila ajedrez alba alce aldea alfombra algodon alpaca
ambar ancla anillo antena arbol arcilla arco ardilla arena arpa arroyo arroz
astro atun aurora avena avion avispa azahar azul balcon ballena bambu banco
barco barro bisonte boca bosque bote brasa brisa brocha bronce bruma bufalo
buho burro caballo cabra cacao cactus cafe caja calma camello camino campana
campo canario cangrejo canoa capa caracol carbon carta casa cascada castor
cebra cedro ceibo cereza cerro cielo ciervo cima cisne ciudad clavel clavo
cobre coco cohete colina cometa condor conejo copa coral corcho corona costa
cristal cuarzo cubo cuchara cuerda cuero cueva cumbre dado dama delfin delta
desierto diamante disco dorado duna durazno eco encina enebro enero erizo
escalera espejo espiga estanque estepa estrella faisan faro farol feria fiesta
flauta flecha flor foca fogata fresa fruta fuego fuente gacela gallo ganso
garza gato gaviota gema girasol glaciar globo golondrina gorrion granate
granero granito grillo grulla guante guitarra halcon hamaca harina helecho
hielo hiedra hierro higo hilo hoguera hoja hongo horno huerta humo iguana
iman invierno isla jabali jade jaguar jardin jazmin jilguero jirafa juego
junco kiwi koala lago laguna lana lancha lapiz laurel lava lazo leche
lechuza lemur lente leon libro liebre lienzo lila lima limon lince linterna
lirio llama llave lluvia lobo loro luna lupa luz madera maiz malva mango
manta manzana mapa marea marfil mariposa marmol martillo mate medalla medano
melon menta mesa metal miel mimbre mirlo molino moneda monte mora morsa mosaico
mueble muelle musgo nacar naranja nave nido niebla nieve noche nogal nota
nube nuez nutria oasis oceano ola olivo olmo onda opalo orilla oro ostra
otono oveja pala palma paloma pampa pan panda papel parque pasto pato pavo
pelota pera perla perro pez piano piedra pino pintor pirata pizarra planeta
plata playa plaza pluma polen pomelo poncho pozo prado puente puerta puerto
pulpo puma quena queso rama rana rayo red regata reloj remo reno rio risco
roble roca rocio rombo rosa rubi rueda ruta sabana sable salmon salto sandia
sapo sauce selva semilla sendero senda serrano sierra silla silbato sobre sol
sombra sombrero sonido tabla taller tambor tango tarde taza techo tejado tela
telar temple terraza tesoro tienda tierra tigre timon tinta tiza toldo tomate
topacio tormenta torre tortuga trebol tren trigo trineo trompo tronco trucha
trueno tucan tulipan tunel turquesa uva vaca valle vapor vela velero venado
ventana verano vereda viaje vidrio viento vino violeta violin volcan yate
yerba yunque zafiro zanja zapato zorro zorzal zumo
`
  .split(/\s+/)
  .filter(Boolean);

/** Ej.: "tigre-faro-nube-42". Usa el generador aleatorio criptográfico. */
export function generateRoomCode() {
  const word = () => WORDS[randomInt(WORDS.length)];
  return `${word()}-${word()}-${word()}-${10 + randomInt(90)}`;
}

export const ROOM_CODE_RE = /^[a-z0-9-]{4,80}$/;
