/** The six words that name a machine key while an operator pairs a machine (SPEC §4.3). */

/**
 * 1,024 words, so each stands for 10 bits. Order matters: both sides must read a key as the same
 * words, and enrollment records keep them. Never edit this list.
 */
export const WORDS: ReadonlyArray<string> = `
  acorn actor adult agent alarm album alert alley almond alpha amber anchor angel angle animal
  ankle answer apple april apron arch arena arrow artist atlas atom attic august aunt autumn
  avenue award baby bacon badge bagel baker balcony ball bamboo banana band banjo bank barber
  barley barn basil basket bat beach bean bear beaver bee beetle belt bench berry bicycle bird
  biscuit bishop bison black blade blanket blaze block bloom blossom blouse blue board boat body
  bolt bone bonus book boot border bottle boulder bowl box boxer brain branch brass bread breeze
  brick bride bridge bronze broom brother brown brush bubble bucket buffalo builder bulb bull
  bundle bunny burger bush butter button buyer cabbage cabin cable cactus cage cake camel camera
  camp canal canary candle candy canoe canvas cape captain caravan carbon card cargo carpet carrot
  cart castle cat cattle cave cedar ceiling celery cello cement center chair champion channel
  chapel chapter charm cheese cherry chess chest chicken chief child chimney circle circus citizen
  city clay clever cliff clinic cloak clock cloth cloud clover clown club coach coal coast cobra
  cocoa coconut coffee coin collar color comet comic compass concert copper coral corn corner
  cotton couch country cousin cowboy crab cradle crane crater crayon cream creek cricket crisp
  crow crowd crystal cube cup cupboard curtain cushion cycle daisy dance dancer danger dawn deer
  denim dentist depot desert desk dessert diamond diary dinner disco dish diver doctor dog dolphin
  donkey door double dove dragon drama drawer dream dress drill drink driver drum duck dune dust
  eagle earth easel east echo eclipse edge editor eel effort egg eight elbow elder electric
  elephant elevator elk ember emerald empire empty engine envelope equal eraser escape evening
  event exit expert express eye fabric falcon family farm farmer father feast feather fence ferry
  festival fiddle field fig finger fire fish five flag flame flannel flash fleet flight flint
  flock floor flower flute fog folder forest fork forum fossil fountain four fox frame freezer
  fresh friday friend frog frost fruit funnel future galaxy gallery gallon game garage garden
  garlic garnet gate gazelle gecko gem gentle giant ginger giraffe glacier glass globe glove glue
  goat goblet gold golf goose gopher gorilla grain grandma granite grape graph grass gravel gravy
  green grill grove guard guest guide guitar gull habit hall hamburger hammer hammock hamster hand
  handle happy harbor harness harp harvest hawk hazel head heart heater hedge helmet herb hero
  heron hill hinge hippo hobby hockey holiday hollow honey hood hook horizon horse hotel hour
  house humble hundred hunter icicle idea igloo iguana index indigo infant insect invent iris iron
  island ivory ivy jacket jaguar january jasmine jazz jeans jelly jewel jigsaw jockey journey
  judge juggler juice july jumbo jungle junior jury kangaroo kayak kennel kettle kidney king
  kingdom kiosk kitchen kite kitten kiwi knee koala label ladder lady lagoon lake lamb lamp
  lantern laptop laser laundry lava lawn lawyer layer leaf leather lecture legend lemon lentil
  leopard lesson letter lettuce library lilac lily lime linen lion lizard llama lobster locket
  lodge lotus lucky lunar lunch lynx machine magazine magic magnet mango mansion maple marble
  march margin marina market marmot mask mast mattress meadow melody melon member menu mercury
  metal meteor midnight milk million mineral minute mirror mitten mixer model modem monday money
  monkey month moon moose morning mosaic moss mother motor mountain mouse mouth movie muffin mule
  muscle museum mushroom music mustard napkin narrow nature navy neck necklace needle nephew nerve
  nest net nickel night nine noodle noon normal north nose note notebook november number nurse
  nutmeg nylon oak oasis oat ocean october octopus office oil olive omelet onion opal opera orange
  orbit orchard orchestra orchid organ ostrich otter outlet oval oven owl owner oxygen oyster
  package paddle page paint pajama palace palm pancake panda panel panther papaya paper parade
  parent park parrot party pasta pastry patrol peach peacock peanut pear pearl pebble pecan pedal
  pelican pencil penguin pepper perfume person phone photo piano pickle picnic picture pie pigeon
  pillow pilot pine pink pioneer pipe pirate pizza planet plank plastic plaza plum plumber pocket
  poem poet polar police polish polo pond pony popcorn poppy porch portrait postcard potato potter
  powder prairie present pretzel prince printer prize puddle pulley pumpkin puppet puppy purple
  purse puzzle pyramid quail quarter quartz queen question quiet quill quilt quiver quiz rabbit
  raccoon racket radar radio radish raft rail rainbow raisin ramp ranch ranger raven razor recipe
  record red reef referee relay reptile rescue ribbon rice rider ring river road robin robot
  rocket roof rooster root rope rose rowboat royal rubber ruby ruler runner rural rust saddle
  safari saffron sail sailor salad salmon salt sample sandal sandwich satin saturn sauce sauna
  sausage scarf school science scissors scooter scout screen screw sculptor seal season secret
  seed seven shadow shallow shark sheep sheet shelf shell shepherd sheriff shield ship shirt shoe
  shore shovel shower shrimp shrub silk silver simple singer sister skate sketch skirt skunk sky
  slate sleeve slipper sloth smile smoke snail snake snow soap soccer sock sofa soldier sonnet
  south spade sparrow speaker spider spinach spiral sponge spoon spring spruce square squash squid
  squirrel stable stadium stage star statue steel stereo stone stool stork storm story stove straw
  stream street string student studio submarine subway sugar summer summit sunday sunset supper
  surf swan sweater swim swing syrup table tablet tadpole tailor talent tango tank target taxi tea
  teacher teapot telescope temple tennis tent theater thimble thistle thread throne thumb thunder
  ticket tiger timber tire toast toaster tomato tooth topaz torch tornado tortoise toucan towel
  tower town tractor traffic trail train trapeze travel treasure tree triangle tribe trophy trout
  truck trumpet trunk tuba tulip tundra tunnel turkey turnip turtle tutor twelve twig twin
  umbrella uncle unicorn uniform universe urban useful vacuum valley valve vanilla vase vault
  vector velvet vendor venue video view village vine vinegar violet violin virtue visitor volcano
  voyage vulture waffle wagon waiter wall wallet walnut walrus warm wasp watch water weasel
  weather wedding wednesday weekend whale wheat wheel whisker whistle willow window wing winner
  winter wizard wolf wombat wonder wood wool world worm wrist writer yacht yard yellow yogurt
  young zebra zero zigzag zipper zone zoo
`
  .trim()
  .split(/\s+/)

/** The first 60 bits of a machine key id, which is the SHA-256 of the public key, as six words. */
export const fingerprintWordsOf = (machineKeyId: string): Array<string> => {
  const bits = BigInt(`0x${machineKeyId.slice(0, 15)}`)
  return [50n, 40n, 30n, 20n, 10n, 0n].map(
    (shift) => WORDS[Number((bits >> shift) & 1023n)] as string,
  )
}
